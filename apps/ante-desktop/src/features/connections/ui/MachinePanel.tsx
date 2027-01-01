import { askFirst } from "../../../platform/tauri/askFirst";
import { storeItem } from "../../../shared/lib/storedChange";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useRef, useState } from "react";
import { requestPreview } from "../../preview/model/previewStore";
import { remoteRequest } from "../model/connections";
import { verificationUrlAllowed } from "../model/authUrls";
import { useMachinePoll } from "../model/machineQueries";
import {
  autoForwardCandidates, estimateCost, groupRecipes, idleBadge, previewChip, recipeLabel, setupSummary, statsLines,
} from "../model/machines";
import type {
  AuthFlowView, AuthProviderView, AuthStatusView, BootstrapStatus, ForwardView, HostPort, MachineStatsView,
  PrivilegedActionView, RecipeRow, RemoteMachine, VaultEntryView,
} from "../model/protocol";
import { MachineChip } from "./MachineChip";

const btn = "rounded-lg bg-selection px-2.5 py-1.5 text-[12px] font-medium hover:bg-selection-hover disabled:opacity-40";
const quiet = "px-2 py-1 text-[12px] text-content/55 hover:text-content disabled:opacity-40";
const card = "rounded-xl border border-stroke divide-y divide-stroke";
const row = "flex items-center gap-3 px-4 py-3 text-[13px]";
const note = "px-4 py-3 text-[12px] text-content/50";

function Unsupported({ what }: { what: string }) {
  return <p className={note}>This machine's Ante Host does not offer {what} yet. Update the host from the machine's row above.</p>;
}
const safeOpen = (provider: string, url: string | undefined) => {
  if (url && verificationUrlAllowed(provider, url)) void openUrl(url).catch(() => undefined);
};

/* ---- cpu, memory, disk, cost ---- */
export function StatsSection({ machine }: { machine: RemoteMachine }) {
  const { data, unsupported, error } = useMachinePoll<MachineStatsView>(machine.id, "machine.stats", {}, 5000);
  const [rate, setRate] = useState(() => {
    try { return Number(localStorage.getItem(`ante.machine-rate.${machine.id}`)) || 0; } catch { return 0; }
  });
  if (unsupported) return <Unsupported what="resource stats" />;
  if (!data) return <p className={note}>{error || "Reading machine stats…"}</p>;
  const lines = statsLines(data);
  const idle = idleBadge(data.idleMs);
  return (
    <div className={card} aria-label="Resources">
      {lines.banner ? <p role="alert" className={`${note} text-content`}>{lines.banner}</p> : null}
      <div className={row}><span className="w-24 text-content/50">CPU</span>{lines.cpu}</div>
      <div className={row}><span className="w-24 text-content/50">Memory</span>{lines.memory}</div>
      <div className={row}><span className="w-24 text-content/50">Disk</span>{lines.disk}</div>
      {data.sessions.map((s) => (
        <div key={s.pid} className={row}><span className="w-24 text-content/50">Session</span>{s.cpuPercent}% CPU · {Math.round(s.rssKb / 1024)} MB · {s.processes} processes</div>
      ))}
      <div className={row}>
        <span className="w-24 text-content/50">Cost</span>
        <label className="flex items-center gap-2 text-[12px]">
          Hourly rate
          <input
            aria-label="Hourly rate"
            className="w-20 rounded-md border border-content/15 bg-content/3 px-2 py-1"
            inputMode="decimal"
            value={rate || ""}
            onChange={(e) => {
              const v = Number(e.target.value) || 0;
              setRate(v);
              try { storeItem(`ante.machine-rate.${machine.id}`, String(v)); } catch { /* optional */ }
            }}
          />
        </label>
        <span>{rate ? `≈ ${estimateCost(rate, data.uptimeSeconds)} since boot` : "Enter a rate for an estimate"}</span>
        {idle ? <span className="ml-auto rounded-full bg-content/8 px-2 py-0.5 text-[11px]">{idle}</span> : null}
      </div>
    </div>
  );
}

/* ---- Machine > Accounts: the auth broker panel ---- */
function storageText(s: AuthStatusView) {
  if (s.runAs === "agent") return "stored for the agent user";
  if (s.storage.kind === "none") return "";
  const loose = s.storage.files.some((f) => f.fixed);
  return `stored in a file (0600)${loose ? ", permissions tightened" : ""}`;
}
export function AccountsSection({ machine }: { machine: RemoteMachine }) {
  const providers = useMachinePoll<AuthProviderView[]>(machine.id, "auth.providers", {}, 30000);
  const statuses = useMachinePoll<AuthStatusView[]>(machine.id, "auth.statusAll", {}, 15000);
  const [flow, setFlow] = useState<AuthFlowView>();
  const [error, setError] = useState("");
  const [vendor, setVendor] = useState<Record<string, string>>({});
  const [now, setNow] = useState(Date.now());
  const timer = useRef<ReturnType<typeof setInterval>>(undefined);
  const stop = () => { if (timer.current) clearInterval(timer.current); timer.current = undefined; };
  useEffect(() => stop, []);
  useEffect(() => { if (!flow || flow.state !== "waiting") return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [flow]);
  if (providers.unsupported) return <Unsupported what="sign-in management" />;
  const begin = async (provider: string) => {
    setError(""); stop();
    try {
      let f = await remoteRequest<AuthFlowView>(machine.id, "auth.begin", { provider });
      setFlow(f);
      if (f.state === "use-terminal") return;
      timer.current = setInterval(() => {
        void remoteRequest<AuthFlowView>(machine.id, "auth.poll", { flowId: f.id }).then((next) => {
          f = next; setFlow(next);
          if (!["starting", "waiting"].includes(next.state)) { stop(); statuses.refresh(); }
        }, (r) => { stop(); setError(String(r)); });
      }, 1500);
    } catch (reason) { setError(String(reason instanceof Error ? reason.message : reason)); }
  };
  const cancel = async () => {
    if (!flow) return;
    stop();
    await remoteRequest(machine.id, "auth.cancel", { flowId: flow.id }).catch(() => undefined);
    setFlow(undefined);
  };
  const signOut = async (provider: string) => {
    setError("");
    try {
      const r = await remoteRequest<{ vendorRevokeUrl: string; useTerminal?: boolean }>(machine.id, "auth.revoke", { provider });
      if (r.vendorRevokeUrl) setVendor((v) => ({ ...v, [provider]: r.vendorRevokeUrl }));
      statuses.refresh();
    } catch (reason) { setError(String(reason instanceof Error ? reason.message : reason)); }
  };
  const byProvider = new Map((statuses.data ?? []).map((s) => [s.provider, s]));
  return (
    <div className={card} aria-label="Accounts">
      <p className={note}>Tokens are created on {machine.name} and stay there. They are never copied from this Mac unless you choose one below. Agents can only use what you allow; push, deploy and delete ask you here first.</p>
      {error ? <p role="alert" className={note}>{error}</p> : null}
      {(providers.data ?? []).map((p) => {
        const s = byProvider.get(p.provider);
        const active = flow?.provider === p.provider ? flow : undefined;
        return (
          <div key={p.provider} className={`${row} flex-wrap`} data-provider={p.provider}>
            <span className="w-28 font-medium">{p.title}</span>
            <span className="min-w-0 flex-1 text-content/55">
              {!p.installed ? "CLI not installed on this machine" : s?.signedIn ? `Signed in · ${storageText(s)}` : "Not signed in"}
            </span>
            {active && active.state === "waiting" ? (
              <div className="flex w-full flex-col gap-1 pl-28" aria-label="Sign-in code">
                {active.userCode ? <span className="font-mono text-2xl tracking-widest" data-testid="user-code">{active.userCode}</span> : null}
                <span className="text-[12px] text-content/50">Expires in {Math.max(0, Math.round((active.expiresAt - now) / 1000))} s</span>
                <span className="flex items-center gap-2">
                  {active.verificationUri && verificationUrlAllowed(p.provider, active.verificationUri) ? (
                    <button className={btn} onClick={() => safeOpen(p.provider, active.verificationUri)}>Open in browser</button>
                  ) : active.verificationUri ? (
                    <span className="text-[12px]" role="alert">Unexpected address, not opened: <code>{active.verificationUri}</code></span>
                  ) : null}
                  {active.userCode ? <button className={btn} onClick={() => void navigator.clipboard?.writeText(active.userCode!)}>Copy</button> : null}
                  <button className={quiet} onClick={() => void cancel()}>Cancel</button>
                </span>
              </div>
            ) : active?.state === "use-terminal" ? (
              <div className="w-full pl-28 text-[12px] text-content/60">
                This sign-in finishes in a terminal on {machine.name}. Run:{" "}
                <code className="select-all rounded bg-content/6 px-1">{(active.terminalCommand ?? []).join(" ")}</code>
              </div>
            ) : active && ["failed", "expired", "cancelled"].includes(active.state) ? (
              <span className="text-[12px] text-content/60">{active.message ?? active.state}</span>
            ) : null}
            {p.installed && !(active && ["waiting", "starting"].includes(active.state)) ? (
              s?.signedIn ? (
                <>
                  <button className={btn} onClick={() => void signOut(p.provider).then(() => begin(p.provider))}>Rotate</button>
                  <button className={quiet} onClick={() => void signOut(p.provider)}>Sign out</button>
                </>
              ) : (
                <button className={btn} onClick={() => void begin(p.provider)}>Sign in</button>
              )
            ) : null}
            {vendor[p.provider] ? (
              <div className="w-full pl-28 text-[12px] text-content/55">
                Signing out here removes the local login. Finish revoking at the vendor:{" "}
                {verificationUrlAllowed(p.provider, vendor[p.provider]) ? (
                  <button className="underline" onClick={() => safeOpen(p.provider, vendor[p.provider])}>open the token page</button>
                ) : <span>(address not recognised)</span>}
              </div>
            ) : null}
          </div>
        );
      })}
      <VaultForm machine={machine} />
    </div>
  );
}

function VaultForm({ machine }: { machine: RemoteMachine }) {
  const vault = useMachinePoll<{ entries: VaultEntryView[]; expiring: VaultEntryView[] }>(machine.id, "vault.list", {}, 30000);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: "", provider: "vercel", cls: "owner-gated", value: "", fromMac: false, confirm: "" });
  const [msg, setMsg] = useState("");
  if (vault.unsupported) return null;
  const save = async () => {
    try {
      await remoteRequest(machine.id, "vault.put", {
        name: form.name, provider: form.provider, class: form.cls, value: form.value,
        source: form.fromMac ? "this-mac" : "entered", confirmMachine: form.fromMac ? form.confirm : undefined,
      });
      setForm({ ...form, value: "", confirm: "" });
      setMsg("Saved on the machine. The value is not shown again.");
      vault.refresh();
    } catch (reason) { setMsg(String(reason instanceof Error ? reason.message : reason)); }
  };
  return (
    <div className="px-4 py-3 text-[12px]">
      {(vault.data?.expiring.length ?? 0) > 0 ? <p role="status" className="mb-2">Expiring within 7 days: {vault.data!.expiring.map((e) => e.name).join(", ")}</p> : null}
      {(vault.data?.entries ?? []).map((e) => (
        <div key={e.name} className="flex items-center gap-2 py-0.5">
          <span>{e.name}</span><span className="text-content/50">{e.provider} · {e.class === "owner-gated" ? "only the host can use it (needs approval)" : "agents can read it"}</span>
          <button className={`${quiet} ml-auto`} onClick={() => void askFirst(`Delete the token “${e.name}” on the machine? This can’t be undone.`).then((yes) => (yes ? remoteRequest(machine.id, "vault.delete", { name: e.name }).then(() => vault.refresh()) : undefined))}>Delete</button>
        </div>
      ))}
      <button className={quiet} onClick={() => setOpen(!open)}>{open ? "Hide" : "Add a token"}</button>
      {open ? (
        <div className="mt-2 flex flex-col gap-2">
          <input aria-label="Token name" placeholder="NAME" className="rounded-md border border-content/15 bg-content/3 px-2 py-1" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <select aria-label="Provider" className="rounded-md border border-content/15 bg-content/3 px-2 py-1" value={form.provider} onChange={(e) => setForm({ ...form, provider: e.target.value })}>
            {["github", "vercel", "cloudflare", "npm", "docker"].map((p) => <option key={p}>{p}</option>)}
          </select>
          <select aria-label="Who may use it" className="rounded-md border border-content/15 bg-content/3 px-2 py-1" value={form.cls} onChange={(e) => setForm({ ...form, cls: e.target.value })}>
            <option value="owner-gated">Only the host, after you approve each use</option>
            <option value="agent-readable">Agents may read it (use a read-only token)</option>
          </select>
          <input aria-label="Token value" type="password" autoComplete="off" className="rounded-md border border-content/15 bg-content/3 px-2 py-1" value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} />
          <label className="flex items-center gap-2"><input type="checkbox" checked={form.fromMac} onChange={(e) => setForm({ ...form, fromMac: e.target.checked })} />This token came from this Mac (a new, narrower token is safer)</label>
          {form.fromMac ? <input aria-label="Type the machine name" placeholder={`Type “${machine.name}” to confirm`} className="rounded-md border border-content/15 bg-content/3 px-2 py-1" value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} /> : null}
          <button className={btn} disabled={!form.name || !form.value || (form.fromMac && form.confirm !== machine.name)} onClick={() => void save()}>Save on {machine.name}</button>
          {msg ? <p role="status">{msg}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

/* ---- ports and previews ---- */
export function PortsSection({ machine, projectId }: { machine: RemoteMachine; projectId?: string }) {
  const ports = useMachinePoll<HostPort[]>(machine.id, "ports.list", {}, 4000);
  const [forwards, setForwards] = useState<ForwardView[]>([]);
  const [error, setError] = useState("");
  const loadForwards = () => invoke<ForwardView[]>("remote_forward_list", { machineId: machine.id }).then(setForwards, () => undefined);
  useEffect(() => { void loadForwards(); }, [ports.data]); // eslint-disable-line react-hooks/exhaustive-deps
  // Forwards opened here close with the panel (the project closing), as the spec's lifetime rule says.
  useEffect(() => () => {
    if (projectId) for (const f of forwardsRef.current) void invoke("remote_forward_close", { machineId: machine.id, remotePort: f.remotePort }).catch(() => undefined);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const forwardsRef = useRef<ForwardView[]>([]);
  forwardsRef.current = forwards;
  const forward = async (port: number) => {
    setError("");
    try {
      const f = await invoke<ForwardView>("remote_forward_open", { machineId: machine.id, remotePort: port });
      setForwards((cur) => [...cur.filter((x) => x.remotePort !== port), f]);
      return f;
    } catch (reason) { setError(String(reason)); return undefined; }
  };
  // Auto-forward only what this project's sessions started (spec 1.4); everything else is one click.
  useEffect(() => {
    if (!ports.data || !projectId) return;
    for (const c of autoForwardCandidates(ports.data, projectId, forwards, machine.id)) void forward(c.port);
  }, [ports.data, projectId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (ports.unsupported) return <Unsupported what="port forwarding" />;
  const mapped = (port: number) => forwards.find((f) => f.remotePort === port);
  return (
    <div className={card} aria-label="Ports">
      {error ? <p role="alert" className={note}>{error}</p> : null}
      {(ports.data ?? []).length === 0 ? <p className={note}>No servers are listening on {machine.name}.</p> : null}
      {(ports.data ?? []).map((p) => {
        const f = mapped(p.port);
        return (
          <div key={p.port} className={row} data-port={p.port}>
            <span className="w-16 font-mono">{p.port}</span>
            <span className="min-w-0 flex-1 truncate text-content/55">{p.command || "process"}{p.cwd ? ` · ${p.cwd}` : ""}</span>
            {f ? (
              <>
                <span className="text-content/50">Forwarded to {f.url.replace(/^https?:\/\//, "")}</span>
                <button className={btn} onClick={() => requestPreview(f.url)} title={previewChip(machine.name, f.localPort)}>Open in preview</button>
                <button className={btn} onClick={() => void openUrl(f.url).catch(() => undefined)}>Open in browser</button>
                <button className={quiet} onClick={() => void invoke("remote_forward_close", { machineId: machine.id, remotePort: p.port }).then(loadForwards)}>Stop</button>
              </>
            ) : <button className={btn} onClick={() => void forward(p.port)}>Forward</button>}
          </div>
        );
      })}
    </div>
  );
}

/* ---- set-up: recipes and bootstrap progress ---- */
export function SetupSection({ machine }: { machine: RemoteMachine }) {
  const recipes = useMachinePoll<{ recipes: RecipeRow[]; agentUser: string; running: boolean }>(machine.id, "bootstrap.recipes", {}, 20000);
  const [running, setRunning] = useState(false);
  const status = useMachinePoll<BootstrapStatus>(machine.id, "bootstrap.status", {}, 1500, running);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [script, setScript] = useState("");
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState<string[]>([]);
  useEffect(() => { if (running && status.data && !status.data.running) { setRunning(false); recipes.refresh(); } }, [status.data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (recipes.unsupported) return <Unsupported what="toolchain setup" />;
  const rows = recipes.data?.recipes ?? [];
  const selected = rows.filter((r) => picked[r.id] ?? (r.default && r.state !== "already-installed" && !r.requiresAnteLinux)).map((r) => r.id);
  const run = async () => {
    setError("");
    try {
      if (selected.includes("agent-user")) setScript((await remoteRequest<{ agentUserScript?: string }>(machine.id, "bootstrap.plan", { ids: ["agent-user"] })).agentUserScript ?? "");
      await remoteRequest(machine.id, "bootstrap.run", { ids: selected, confirmed });
      setRunning(true);
    } catch (reason) { setError(String(reason instanceof Error ? reason.message : reason)); }
  };
  const results = status.data?.results ?? [];
  const groups = groupRecipes(rows);
  const line = (r: RecipeRow) => {
    const label = recipeLabel(r, results.find((x) => x.id === r.id));
    const res = results.find((x) => x.id === r.id);
    return (
      <div key={r.id} className={`${row} flex-wrap`} data-recipe={r.id}>
        <input type="checkbox" aria-label={`Install ${r.title}`} disabled={r.requiresAnteLinux || running} checked={selected.includes(r.id)} onChange={(e) => setPicked({ ...picked, [r.id]: e.target.checked })} />
        <span className="flex-1">{r.title}{r.runAs === "agent" ? <span className="text-content/45"> · for the agent user</span> : null}</span>
        <span data-tone={label.tone} className="text-[12px] text-content/60">{label.text}</span>
        {res?.state === "needs-confirmation" ? <button className={btn} onClick={() => setConfirmed([...confirmed, r.id])}>Confirm vendor script</button> : null}
        {res?.commands ? <pre className="w-full overflow-x-auto rounded bg-content/6 p-2 text-[11px]">{res.commands.join("\n")}</pre> : null}
      </div>
    );
  };
  return (
    <div className={card} aria-label="Set up">
      <p className={note}>Installs into this account's home folder. Nothing is installed system-wide without showing you the exact commands. {setupSummary(rows, results, running) ?? ""}</p>
      {error ? <p role="alert" className={note}>{error}</p> : null}
      {groups.user.map(line)}
      {groups.admin.length ? <p className="px-4 pt-3 text-[12px] font-medium">Needs administrator</p> : null}
      {groups.admin.map(line)}
      {groups.unavailable.map(line)}
      {script ? <pre aria-label="Agent user setup commands" className="overflow-x-auto p-3 text-[11px]">{script}</pre> : null}
      <div className="px-4 py-3"><button className={btn} disabled={running || selected.length === 0} onClick={() => void run()}>{running ? "Setting up…" : "Set up selected"}</button></div>
    </div>
  );
}

/* ---- privileged-action approvals ---- */
export function ActionCard({ machine, action, onDecide }: { machine: RemoteMachine; action: PrivilegedActionView; onDecide: (id: string, d: "approve" | "deny") => void }) {
  return (
    <div className="flex flex-col gap-2 px-4 py-3 text-[13px]" data-action={action.id}>
      <div className="flex items-center gap-2"><MachineChip machine={machine} /><span className="text-content/50">{action.projectId ? `${action.cwd}${action.branch ? ` · ${action.branch}` : ""}` : action.cwd}</span></div>
      <code className="whitespace-pre-wrap break-all rounded bg-content/6 px-2 py-1 text-[12px]">{action.argv.join(" ")}</code>
      <p>{action.summary || (action.class === "delete" ? "Deletes something" : "Pushes or deploys something")}. Runs once, on {machine.name}.</p>
      {action.origin === "phone" ? <p className="text-[12px] text-content/55">From your phone. Can only be approved here.</p> : null}
      <div className="flex gap-2"><button className={btn} onClick={() => onDecide(action.id, "approve")}>Approve</button><button className={quiet} onClick={() => onDecide(action.id, "deny")}>Deny</button></div>
    </div>
  );
}
export function ActionApprovals({ machine }: { machine: RemoteMachine }) {
  const list = useMachinePoll<PrivilegedActionView[]>(machine.id, "actions.list", { status: "pending" }, 3000);
  const [error, setError] = useState("");
  if (list.unsupported || !list.data?.length) return error ? <p role="alert" className={note}>{error}</p> : null;
  return (
    <div className={card} aria-label={`Approvals for ${machine.name}`}>
      {error ? <p role="alert" className={note}>{error}</p> : null}
      {list.data.map((a) => (
        <ActionCard key={a.id} machine={machine} action={a} onDecide={(id, decision) => void remoteRequest(machine.id, "actions.decide", { id, decision }).then(list.refresh, (r) => setError(String(r)))} />
      ))}
    </div>
  );
}

/* ---- the machine page ---- */
type Tab = "overview" | "accounts" | "ports" | "setup";
export function MachinePanel({ machine }: { machine: RemoteMachine }) {
  const [tab, setTab] = useState<Tab>("overview");
  const tabs: [Tab, string][] = [["overview", "Overview"], ["accounts", "Accounts"], ["ports", "Ports"], ["setup", "Set up"]];
  return (
    <div className="flex flex-col gap-3 bg-content/2 px-4 py-4" aria-label={`${machine.name} details`}>
      <ActionApprovals machine={machine} />
      <div role="tablist" className="flex gap-1">
        {tabs.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={`${tab === id ? "bg-selection" : ""} rounded-lg px-3 py-1.5 text-[12px]`} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>
      {tab === "overview" ? <StatsSection machine={machine} /> : null}
      {tab === "accounts" ? <AccountsSection machine={machine} /> : null}
      {tab === "ports" ? <PortsSection machine={machine} /> : null}
      {tab === "setup" ? <SetupSection machine={machine} /> : null}
    </div>
  );
}

/** Pending privileged actions across every machine, for the existing Approvals area. */
export function RemoteActionApprovals({ machines }: { machines: RemoteMachine[] }) {
  return <>{machines.filter((m) => m.ssh).map((m) => <ActionApprovals key={m.id} machine={m} />)}</>;
}
