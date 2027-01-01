import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import {
  Cloud,
  Internet,
  Loader,
  Plus,
  Terminal,
  Trash2,
} from "../../../shared/ui/icons";
import {
  connectMachine,
  describeRemoteMachine,
  disconnectMachine,
  refreshRemoteMachines,
  remoteRequest,
  useRemoteMachines,
} from "../model/connections";
import { MachinePanel, RemoteActionApprovals } from "./MachinePanel";
import {
  type RemoteMachine,
  type SshSetup,
} from "../model/protocol";
import { RemoteBrowserPanel } from "./RemoteBrowserPanel";
import { CreateSandboxForm } from "./CreateSandboxForm";
import { machineIcon } from "./MachinePicker";
import { connectSandbox, type Sandbox } from "../model/sandboxes";
import {
  remoteMachinesBuilt,
  setRemoteMachinesEnabled,
  useRemoteMachinesEnabled,
} from "../model/remoteGate";

const input =
  "w-full rounded-lg border border-content/15 bg-content/3 px-3 py-2 text-[13px] outline-none focus:border-content/35";
const button =
  "rounded-lg bg-selection px-3 py-2 text-[13px] font-medium hover:bg-selection-hover disabled:opacity-40";

const methods = [
  { label: "SSH", Icon: Terminal },
  { label: "Host URL", Icon: Internet },
  { label: "Sandbox", Icon: Cloud },
] as const;

function MachinesPanel() {
  const { machines, loaded } = useRemoteMachines();
  const [adding, setAdding] = useState<(typeof methods)[number]["label"]>();
  const [working, setWorking] = useState(false);
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [port, setPort] = useState("");
  const [jobId, setJobId] = useState<string>();
  const [job, setJob] = useState<SshSetup>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [answer, setAnswer] = useState("");
  const [answering, setAnswering] = useState(false);
  const [status, setStatus] = useState<Record<string, string>>({});
  const [needsUpdate, setNeedsUpdate] = useState<Record<string, boolean>>({});
  const [capabilities, setCapabilities] = useState<Record<string, string[]>>(
    {},
  );
  const [updatingMachine, setUpdatingMachine] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  const [managing, setManaging] = useState<string>();
  const [revoking, setRevoking] = useState(false);
  const [url, setUrl] = useState("http://127.0.0.1:3774");
  const [token, setToken] = useState("");
  const alive = useRef(true);
  const currentJob = useRef<string | undefined>(undefined);
  const submitting = useRef(false);
  const progress = useRef<HTMLDivElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (currentJob.current)
        void invoke("remote_ssh_cancel", { jobId: currentJob.current }).catch(
          () => {},
        );
    };
  }, []);
  useEffect(() => {
    if (!jobId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await invoke<SshSetup>("remote_ssh_poll", { jobId });
        if (disposed) return;
        setJob(next);
        if (next.done) {
          currentJob.current = undefined;
          submitting.current = false;
          setBusy(false);
          setJobId(undefined);
          setAnswer("");
          if (next.error) setError(next.error);
          else if (next.machine) {
            setAdding(undefined);
            setTarget("");
            setName("");
            setPort("");
            setNotice(
              updatingMachine
                ? `${next.machine.name} was updated and reconnected.`
                : `${next.machine.name} is connected. To work on it, click + next to Projects in the project rail and choose Open folder on a machine.`,
            );
            setUpdatingMachine(undefined);
            setStatus((current) => ({
              ...current,
              [next.machine!.id]: "Connected",
            }));
            refreshRemoteMachines();
          }
          return;
        }
      } catch (reason) {
        if (disposed) return;
        setError(String(reason));
        void invoke("remote_ssh_cancel", { jobId }).catch(() => {});
        currentJob.current = undefined;
        submitting.current = false;
        setBusy(false);
        setJobId(undefined);
        return;
      }
      timer = setTimeout(() => void poll(), 350);
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [jobId, updatingMachine]);
  useEffect(() => {
    setAnswer("");
    setAnswering(false);
    if (job?.prompt)
      progress.current?.scrollIntoView?.({
        block: "nearest",
        behavior: "smooth",
      });
  }, [job?.prompt?.id]);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      if (!busy)
        await Promise.all(
          machines.map(async (machine) => {
            let label = "Connected";
            try {
              const host = await describeRemoteMachine(machine);
              if (!host.providers.length)
                label = "Connected · install a supported provider on the host";
              const update =
                !host.capabilities?.includes("workspace.run") ||
                !host.capabilities?.includes("git.worktreeCreate");
              if (update)
                label =
                  "Connected · host update needed for Explorer and Changes";
              if (!disposed) {
                setNeedsUpdate((current) => ({
                  ...current,
                  [machine.id]: update,
                }));
                setCapabilities((current) => ({
                  ...current,
                  [machine.id]: host.capabilities ?? [],
                }));
              }
            } catch {
              label = "Offline";
            }
            if (!disposed)
              setStatus((current) => ({ ...current, [machine.id]: label }));
          }),
        );
      if (!disposed) timer = setTimeout(() => void check(), 10_000);
    };
    void check();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [machines, busy]);
  const begin = async (
    machine?: RemoteMachine,
    upgrade = false,
    sandbox?: Sandbox,
  ) => {
    if (!alive.current || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    setNotice(
      sandbox
        ? `${sandbox.name} was created. Delete it on exe.dev to stop billing.`
        : "",
    );
    setJob(undefined);
    setUpdatingMachine(upgrade ? machine?.id : undefined);
    try {
      const id = machine
        ? await invoke<string>("remote_ssh_reconnect", {
            machineId: machine.id,
            ...(upgrade ? { upgrade: true } : {}),
          })
        : sandbox
          ? await connectSandbox(sandbox)
          : await invoke<string>("remote_ssh_begin", {
              target: target.trim(),
              name: name.trim(),
              port: port ? Number(port) : null,
            });
      if (!alive.current) {
        await invoke("remote_ssh_cancel", { jobId: id });
        return;
      }
      currentJob.current = id;
      setJobId(id);
    } catch (reason) {
      submitting.current = false;
      if (alive.current) {
        setError(String(reason));
        setBusy(false);
      }
    }
  };
  const respond = async (value: string) => {
    if (!jobId || !job?.prompt || answering) return;
    setAnswering(true);
    setError("");
    try {
      await invoke("remote_ssh_answer", {
        jobId,
        promptId: job.prompt.id,
        answer: value,
      });
      setAnswer("");
    } catch (reason) {
      setError(String(reason));
      setAnswering(false);
    }
  };
  const remove = async (machine: RemoteMachine, revoke: boolean) => {
    setError("");
    setNotice("");
    setRevoking(true);
    try {
      if (revoke) {
        try {
          await remoteRequest(machine.id, "devices.revokeSelf");
        } catch (reason) {
          throw new Error(
            `Could not revoke access, so ${machine.name} was not removed: ${String(reason)}. Reconnect and try again, or remove it from this desktop only and revoke it on the host with ante-host devices and ante-host revoke <device-id>.`,
          );
        }
      }
      await disconnectMachine(machine.id);
      setRemoving(undefined);
      setNotice(
        revoke
          ? `${machine.name} was removed and this desktop's access was revoked. The host and its sessions keep running.`
          : `${machine.name} was removed from this desktop. The host and its sessions keep running, and it still accepts this desktop's credential.`,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (alive.current) setRevoking(false);
    }
  };
  return (
    <div className="flex flex-col gap-4">
      <RemoteActionApprovals machines={machines} />
      {machines.length > 0 && !adding ? (
        <div className="divide-y divide-stroke overflow-hidden rounded-xl border border-stroke">
          {machines.map((machine) => {
            const Icon = machineIcon(machine);
            return (
              <div key={machine.id}>
                <div className="flex items-center gap-3 px-4 py-3">
                  <Icon className="size-5 shrink-0 text-content/55" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-[13px] font-medium">
                      <span className="truncate" title={machine.name}>
                        {machine.name}
                      </span>
                      {machine.sandboxProvider && (
                        <span className="shrink-0 rounded bg-content/6 px-1.5 py-0.5 text-[11px] text-content/65">
                          Sandbox
                        </span>
                      )}
                    </div>
                    <div className="mt-1 break-words text-[12px] text-content/55">
                      {machine.sandboxProvider === "exe"
                        ? "exe.dev"
                        : machine.ssh
                          ? `SSH · ${machine.ssh.target}${machine.ssh.port ? ` · port ${machine.ssh.port}` : ""}`
                          : machine.endpoint}{" "}
                      · {status[machine.id] ?? "Checking connection…"}
                    </div>
                    {machine.ssh && needsUpdate[machine.id] ? (
                      <div className="mt-1 text-[11px] text-content/45">
                        Updating restarts the host and interrupts active agent
                        turns.
                      </div>
                    ) : null}
                  </div>
                  {machine.ssh && (
                    <div className="flex shrink-0 items-center gap-2">
                      {needsUpdate[machine.id] ? (
                        <button
                          className={button}
                          disabled={busy}
                          title="Downloads the matching host package and restarts the host; active agent turns will be interrupted"
                          onClick={() => void begin(machine, true)}
                        >
                          Update Host
                        </button>
                      ) : null}
                      <button
                        className={button}
                        aria-expanded={managing === machine.id}
                        onClick={() =>
                          setManaging(
                            managing === machine.id ? undefined : machine.id,
                          )
                        }
                      >
                        Manage
                      </button>
                      {status[machine.id] === "Offline" && (
                        <button
                          className={button}
                          disabled={busy}
                          onClick={() => void begin(machine)}
                        >
                          Reconnect
                        </button>
                      )}
                    </div>
                  )}
                  <button
                    disabled={busy || revoking}
                    className="rounded p-2 text-content/40 hover:bg-selection hover:text-content disabled:opacity-40"
                    aria-label={`Remove ${machine.name}`}
                    title="Remove connection…"
                    onClick={() => {
                      setError("");
                      setRemoving(machine.id);
                    }}
                  >
                    <Trash2 className="size-4" />
                  </button>
                </div>
                {managing === machine.id && machine.ssh ? (
                  <MachinePanel machine={machine} />
                ) : null}
                {capabilities[machine.id]?.length ? (
                  <RemoteBrowserPanel
                    machine={machine}
                    host={{ capabilities: capabilities[machine.id] }}
                  />
                ) : null}
                {removing === machine.id && (
                  <div
                    role="group"
                    aria-label={`Confirm removing ${machine.name}`}
                    className="flex flex-col gap-3 border-t border-stroke bg-content/3 px-4 py-4 text-[12px] leading-relaxed text-content/60"
                  >
                    <p className="text-[13px] font-medium text-content">
                      Remove {machine.name} from this desktop?
                    </p>
                    <p>
                      This closes this desktop’s connection to the machine. It
                      does not stop the host, and its sessions keep running and
                      stay on that machine. You can add it again later.
                      {machine.sandboxProvider === "exe" &&
                        " Delete the VM on exe.dev to stop billing."}
                    </p>
                    <p>
                      Removing alone leaves this desktop’s credential valid on
                      the host. Revoke access to invalidate it first; the
                      machine must be reachable.
                    </p>
                    <p>
                      To stop the host and turn off its background service, run{" "}
                      <code className="rounded bg-content/10 px-1">
                        ~/.ante-host/bin/ante-host service uninstall
                      </code>{" "}
                      on that machine (
                      <code className="rounded bg-content/10 px-1">
                        %USERPROFILE%\.ante-host\bin\ante-host.cmd service
                        uninstall
                      </code>{" "}
                      on Windows). Its sessions and history are kept.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        className={button}
                        disabled={revoking}
                        onClick={() => void remove(machine, true)}
                      >
                        Revoke access and remove
                      </button>
                      <button
                        className={button}
                        disabled={revoking}
                        onClick={() => void remove(machine, false)}
                      >
                        Remove from this desktop only
                      </button>
                      <button
                        className="px-3 py-2 text-[13px] text-content/50"
                        disabled={revoking}
                        onClick={() => setRemoving(undefined)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : null}
      {adding ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="group"
            aria-label="Connection method"
            className="inline-flex gap-0.5 rounded-md border border-content/10 p-0.5 text-[12px]"
          >
            {methods.map(({ label, Icon }) => (
              <button
                key={label}
                type="button"
                aria-pressed={adding === label}
                disabled={busy || working}
                className="flex items-center gap-1.5 rounded-[5px] px-2.5 py-1.5 text-content/55 hover:text-content aria-pressed:bg-selection aria-pressed:text-content"
                onClick={() => {
                  setAdding(label);
                  setError("");
                  setToken("");
                }}
              >
                <Icon className="size-4" />
                {label}
              </button>
            ))}
          </div>
          <button
            className="text-[12px] text-content/55 hover:text-content"
            disabled={busy || working}
            onClick={() => {
              setAdding(undefined);
              setError("");
              setToken("");
            }}
          >
            Cancel
          </button>
        </div>
      ) : (
        <button
          className={`${button} flex items-center gap-2 self-start`}
          disabled={busy || !loaded}
          onClick={() => {
            setAdding("SSH");
            setError("");
            setNotice("");
          }}
        >
          <Plus className="size-4" /> Add machine
        </button>
      )}
      {adding === "Sandbox" && (
        <CreateSandboxForm
          working={working}
          onWorking={setWorking}
          onConnect={(sandbox) => {
            setAdding(undefined);
            void begin(undefined, false, sandbox);
          }}
        />
      )}
      {adding === "SSH" && (
        <form
          className="flex flex-col gap-4 rounded-xl border border-stroke p-5"
          onSubmit={(event) => {
            event.preventDefault();
            void begin();
          }}
        >
          <label className="flex flex-col gap-1.5 text-[12px] text-content/65">
            SSH address
            <input
              autoFocus
              required
              disabled={busy}
              className={input}
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              placeholder="user@my-mac-mini or an SSH alias"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-[12px] text-content/65">
            Name <span className="sr-only">(optional)</span>
            <input
              disabled={busy}
              className={input}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Optional, e.g. Home Mac mini"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
            />
          </label>
          <p className="text-[12px] leading-relaxed text-content/55">
            Ante uses your SSH keys and config to install a background host. On
            Linux with systemd, this also keeps your user services running after
            logout.
          </p>
          <details className="text-[12px] text-content/50">
            <summary className="cursor-pointer">
              SSH port and setup details
            </summary>
            <label className="mt-3 flex max-w-40 flex-col gap-1.5">
              SSH port
              <input
                disabled={busy}
                type="number"
                min={1}
                max={65535}
                className={input}
                value={port}
                onChange={(event) => setPort(event.target.value)}
                placeholder="From SSH config"
              />
            </label>
            <p className="mt-3 leading-relaxed">
              Enable SSH and sign in to your agent on the host. On Windows and
              Mac, stay signed in and keep the machine awake. On Linux, setup
              runs{" "}
              <code className="rounded bg-content/10 px-1">
                loginctl enable-linger
              </code>
              . Without systemd, reconnecting starts the host again.
            </p>
          </details>
          <div className="flex gap-2">
            <button className={button} disabled={busy || !target.trim()}>
              {busy ? "Connecting…" : "Connect"}
            </button>
          </div>
        </form>
      )}
      {busy && jobId && (
        <div
          className="flex flex-col gap-3 rounded-xl border border-stroke p-5"
          role="status"
          ref={progress}
        >
          <div className="flex items-center gap-2 text-[13px]">
            <Loader className="size-4 animate-spin" />
            {job?.message ?? "Starting connection…"}
          </div>
          {job?.prompt && (
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void respond(job.prompt!.confirm ? "yes" : answer);
              }}
            >
              <p className="whitespace-pre-wrap break-words text-[12px] leading-relaxed text-content/70">
                {job.prompt.message}
              </p>
              {!job.prompt.confirm && (
                <input
                  key={job.prompt.id}
                  autoFocus
                  type="password"
                  aria-label="SSH password or passphrase"
                  autoComplete="off"
                  disabled={answering}
                  className={input}
                  value={answer}
                  onChange={(event) => setAnswer(event.target.value)}
                />
              )}
              <div className="flex gap-2">
                <button className={button} disabled={answering}>
                  {job.prompt.confirm ? "Trust host and continue" : "Continue"}
                </button>
                {job.prompt.confirm && (
                  <button
                    type="button"
                    className={button}
                    disabled={answering}
                    onClick={() => void respond("no")}
                  >
                    Reject
                  </button>
                )}
              </div>
            </form>
          )}
          <button
            type="button"
            className="self-start text-[12px] text-content/50 hover:text-content"
            onClick={() => {
              if (jobId)
                void invoke("remote_ssh_cancel", { jobId }).catch((reason) =>
                  setError(String(reason)),
                );
            }}
          >
            Cancel connection
          </button>
        </div>
      )}
      {error && (
        <p
          role="alert"
          className="whitespace-pre-wrap break-words rounded-lg bg-red-500/5 p-3 text-[12px] leading-relaxed text-red-400"
        >
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-[13px] text-emerald-500">
          {notice}
        </p>
      )}
      {adding === "Host URL" && (
        <form
          className="flex flex-col gap-4 rounded-xl border border-stroke p-5 text-[12px] text-content/65"
          onSubmit={(event) => {
            event.preventDefault();
            if (busy) return;
            setBusy(true);
            setError("");
            void connectMachine("", url, token)
              .then((machine) => {
                setToken("");
                setAdding(undefined);
                setNotice(`${machine.name} is connected.`);
              })
              .catch((reason) => setError(String(reason)))
              .finally(() => setBusy(false));
          }}
        >
          <label>
            Host URL
            <input
              required
              disabled={busy}
              className={`${input} mt-1`}
              value={url}
              onChange={(event) => setUrl(event.target.value)}
            />
          </label>
          <label>
            Device token
            <input
              required
              disabled={busy}
              type="password"
              autoComplete="off"
              className={`${input} mt-1`}
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
          </label>
          <button
            className={`${button} self-start text-content`}
            disabled={busy || !url.trim() || !token.trim()}
          >
            {busy ? "Connecting…" : "Connect"}
          </button>
        </form>
      )}
    </div>
  );
}

/**
 * Release gate (round 12): nothing renders without the build flag, and with it the machines stay behind the
 * owner's experimental switch.
 */
export function ConnectionsSettings() {
  if (!remoteMachinesBuilt()) return null;
  return <RemoteMachinesGate />;
}

function RemoteMachinesGate() {
  const enabled = useRemoteMachinesEnabled();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    setBusy(true);
    setError("");
    try {
      await setRemoteMachinesEnabled(!enabled);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-setting-id="remote-machines" className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold text-content">
            Machines{" "}
            <span className="ml-1 rounded bg-content/6 px-1.5 py-0.5 text-[11px] font-normal text-content/60">
              Experimental
            </span>
          </h2>
          <p className="mt-1 text-[12px] leading-relaxed text-content/45">
            Run agents on another computer or a cloud sandbox. Turning this off
            disconnects live setups and forwards.
          </p>
          {error ? (
            <p role="alert" className="mt-2 text-[12px] text-danger">
              {error}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="Enable remote machines (experimental)"
          disabled={busy}
          className={button}
          onClick={() => void toggle()}
        >
          {enabled ? "On" : "Off"}
        </button>
      </div>
      {enabled ? <MachinesPanel /> : null}
    </div>
  );
}
