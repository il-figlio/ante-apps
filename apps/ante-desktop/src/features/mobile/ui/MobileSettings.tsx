import { askFirst } from "../../../platform/tauri/askFirst";
import { accountSignInBuilt } from "../../../shared/lib/accountSignIn";
import { invoke } from "@tauri-apps/api/core";
import { isVisible, startVisibleInterval } from "../../../shared/hooks/useVisibleInterval";
import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { Plus, SmartPhone, Trash2 } from "../../../shared/ui/icons";
import { PairPhoneDialog } from "./PairPhoneDialog";
import { OperatorApprovals } from "./OperatorApprovals";
import { refreshPhoneSandbox } from "../model/phoneSandbox";

type Device = { id: string; name: string; fingerprint: string };
type Status = {
  enabled: boolean;
  listening: boolean;
  name: string;
  fingerprint: string | null;
  openRouter: boolean;
  /** The desktop was launched with ANTE_MOBILE_ROUTER=1; without it the router toggle stays hidden. */
  routerAllowed?: boolean;
  remoteAddress: string;
  routerStatus: string;
  /** Why the saved settings were not used at this start. */
  problem?: string | null;
  addresses: { host: string; port: number }[];
  devices: Device[];
  /** The mode in effect; when none was saved this is the computed default. */
  listenMode?: ListenMode;
  /** "Let your phone talk to your Ante Orchestrator": the owner's opt-in; off by default. */
  operatorLink?: boolean;
  /** "Sandbox phone turns": phone-origin harness turns run under the macOS sandbox. On by default. */
  sandboxPhoneTurns?: boolean;
  /** Hold the Mac awake only while a phone turn runs. Off by default. */
  keepAwake?: boolean;
};
type ListenMode = "tailscale" | "tailscale+lan";
type Invite = { url: string; expires: number; phrase: string };

const input =
  "w-full rounded-lg border border-content/15 bg-content/3 px-3 py-2 text-[13px] outline-none focus:border-content/35";
const button =
  "rounded-lg bg-selection px-3 py-2 text-[13px] font-medium hover:bg-selection-hover disabled:opacity-40";
const quiet =
  "px-3 py-2 text-[13px] text-content/50 hover:text-content disabled:opacity-40";

/**
 * Phone pairing is built in only with `VITE_PHONE_PAIRING=1` (default off; the
 * release script refuses it without `--with-phone`). It also gates the panel's
 * search entry in settings.ts (see `PHONE_PAIRING_ENABLED` imports).
 */
export const PHONE_PAIRING_ENABLED = import.meta.env.VITE_PHONE_PAIRING === "1";

/** Gated entry point. Renders nothing, and starts nothing, while disabled. */
export function MobileSettings() {
  return PHONE_PAIRING_ENABLED ? <MobileSettingsPanel /> : null;
}

/** The ungated panel; kept exported so its own tests do not depend on the flag. */
export function MobileSettingsPanel() {
  const [status, setStatus] = useState<Status | null>(null);
  // What is being typed. Null: the field shows the saved address.
  const [typedRemote, setTypedRemote] = useState<string | null>(null);
  const remote = typedRemote ?? status?.remoteAddress ?? "";
  const [invite, setInvite] = useState<Invite | null>(null);
  const [image, setImage] = useState("");
  const [now, setNow] = useState(() => Date.now() / 1000);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const [confirmingLink, setConfirmingLink] = useState(false);
  const [confirmingSandboxOff, setConfirmingSandboxOff] = useState(false);
  const [claudeTokenSet, setClaudeTokenSet] = useState<boolean | "unavailable" | null>(null);
  const [claudeToken, setClaudeToken] = useState("");
  const [tokenError, setTokenError] = useState("");
  const [editingClaudeToken, setEditingClaudeToken] = useState(false);
  /** Device ids already paired when the visible code was made. */
  const known = useRef<Set<string> | null>(null);

  // Only "set" or "not set" ever comes back; the token stays in Rust and the keychain.
  useEffect(() => {
    invoke<boolean>("claude_phone_token_status")
      .then(setClaudeTokenSet)
      .catch(() => setClaudeTokenSet("unavailable"));
  }, []);

  useEffect(() => {
    let disposed = false;
    let inFlight = false;
    const load = async () => {
      if (inFlight || disposed) return;
      inFlight = true;
      try {
        const next = await invoke<Status>("mobile_status");
        if (!next) throw new Error("Desktop mobile service is unavailable");
        if (!disposed) {
          setStatus(next);
        }
      } catch (reason) {
        if (!disposed) setError(String(reason));
      } finally {
        inFlight = false;
      }
    };
    if (isVisible()) void load();
    const stop = startVisibleInterval(load, 2_000, { requireFocus: false });
    return () => {
      disposed = true;
      stop();
      void invoke("mobile_cancel_invite");
    };
  }, []);

  useEffect(() => {
    if (typedRemote !== null && typedRemote.trim() === status?.remoteAddress)
      setTypedRemote(null);
  }, [status, typedRemote]);

  // A phone that appears while the code is showing just paired with it.
  useEffect(() => {
    if (!invite || !status || !known.current) return;
    const paired = status.devices.find(
      (device) => !known.current!.has(device.id),
    );
    if (!paired) return;
    known.current = null;
    setInvite(null);
    setNotice(`${paired.name} is paired.`);
    void invoke("mobile_cancel_invite");
  }, [invite, status]);

  useEffect(() => {
    let disposed = false;
    if (!invite) {
      setImage("");
      return;
    }
    void QRCode.toDataURL(invite.url, {
      width: 720,
      margin: 2,
      errorCorrectionLevel: "L",
    })
      .then((value) => {
        if (!disposed) setImage(value);
      })
      .catch(() => {
        if (!disposed) setError("Couldn’t draw the code. Copy the pairing link or make a new code.");
      });
    return () => {
      disposed = true;
    };
  }, [invite]);

  useEffect(() => {
    if (!invite) return;
    setNow(Date.now() / 1000);
    const timer = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(timer);
  }, [invite]);

  const act = async (action: () => Promise<unknown>, reportError = setError) => {
    setBusy(true);
    reportError("");
    setNotice("");
    try {
      await action();
      setStatus(await invoke<Status>("mobile_status"));
    } catch (reason) {
      reportError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  const configure = (
    enabled: boolean,
    openRouter: boolean,
    listenMode?: ListenMode,
  ) =>
    invoke("mobile_configure", {
      enabled,
      openRouter,
      // Left out, the saved address stays, also one another window saved.
      ...(typedRemote === null ? {} : { remoteAddress: typedRemote }),
      ...(listenMode ? { listenMode } : {}),
    });
  // The desktop only listens while a phone is paired or being paired.
  const stopListening = () => configure(false, status?.openRouter ?? false);
  const pair = () =>
    act(async () => {
      if (!status?.enabled || !status.listening)
        await configure(true, status?.openRouter ?? false);
      known.current = new Set(status?.devices.map((device) => device.id));
      const next = await invoke<Invite>("mobile_invite");
      setImage("");
      setInvite(next);
    });
  const closeInvite = () =>
    act(async () => {
      await invoke("mobile_cancel_invite");
      known.current = null;
      setInvite(null);
      if (!status?.devices.length) await stopListening();
    });

  const devices = status?.devices ?? [];
  const left = invite ? Math.max(0, Math.floor(invite.expires - now)) : 0;

  return (
    <div
      data-setting-id="mobile-access"
      className="mt-10 flex flex-col gap-5 border-t border-stroke pt-8"
    >
      <div className="flex items-end justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[13px] font-semibold text-content">
              Your phones
            </h2>
            <span className="rounded-md border border-content/10 bg-content/5 px-1.5 py-0.5 text-[10px] font-medium text-content/60">
              Experimental
            </span>
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-content/45">
            Check on projects and conversations in Ante Mobile. Your phone
            connects straight to this desktop. This is still in progress, and
            the iPhone app is an invite-only beta.
          </p>
        </div>
        <button
          className={`${button} flex shrink-0 items-center gap-2`}
          disabled={!status || busy || invite !== null}
          onClick={() => void pair()}
        >
          <Plus className="size-4" /> Pair phone
        </button>
      </div>

      {invite && (
        <PairPhoneDialog
          image={image}
          url={invite.url}
          phrase={invite.phrase}
          left={left}
          busy={busy}
          error={error}
          onNewCode={() => void pair()}
          onError={setError}
          onClose={() => void closeInvite()}
        />
      )}

      {status && devices.length > 0 && !status.listening ? (
        <div className="flex items-center justify-between gap-4 rounded-lg bg-amber-500/5 px-4 py-3 text-[12px] text-amber-500">
          Your phones can’t connect because this desktop isn’t accepting
          connections right now.
          <button
            className={`${button} shrink-0 text-content`}
            disabled={busy}
            onClick={() => void act(() => configure(true, status.openRouter))}
          >
            Reconnect
          </button>
        </div>
      ) : null}

      {devices.length > 0 ? (
        <div className="divide-y divide-stroke overflow-hidden rounded-xl border border-stroke">
          {devices.map((device) => (
            <div key={device.id}>
              <div className="flex items-center gap-3 px-4 py-4">
                <SmartPhone className="size-5 shrink-0 text-content/45" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium">
                    {device.name}
                  </div>
                  <div className="mt-1 text-[12px] text-content/50">Paired</div>
                </div>
                <button
                  disabled={busy}
                  className="rounded p-2 text-content/40 hover:bg-selection hover:text-content disabled:opacity-40"
                  aria-label={`Remove ${device.name}`}
                  title="Remove phone…"
                  onClick={() => {
                    setError("");
                    setRemoving(device.id);
                  }}
                >
                  <Trash2 className="size-4" />
                </button>
              </div>
              {removing === device.id && (
                <div
                  role="group"
                  aria-label={`Confirm removing ${device.name}`}
                  className="flex flex-col gap-3 border-t border-stroke bg-content/3 px-4 py-4 text-[12px] leading-relaxed text-content/60"
                >
                  <p className="text-[13px] font-medium text-content">
                    Remove {device.name}?
                  </p>
                  <p>
                    It disconnects right away and can’t reach this desktop again
                    until you pair it with a new code.
                  </p>
                  <div className="flex gap-2">
                    <button
                      className={button}
                      disabled={busy}
                      onClick={() =>
                        void act(async () => {
                          await invoke("mobile_revoke", {
                            deviceId: device.id,
                          });
                          if (devices.length === 1 && !invite)
                            await stopListening();
                          setRemoving(undefined);
                          setNotice(`${device.name} was removed.`);
                        })
                      }
                    >
                      Remove phone
                    </button>
                    <button
                      className={quiet}
                      disabled={busy}
                      onClick={() => setRemoving(undefined)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      ) : status ? (
        <div className="rounded-xl border border-dashed border-content/15 px-5 py-8 text-center text-[13px] text-content/45">
          {status.enabled === false && "Phone access is off. "}
          Pair your iPhone or iPad with Ante Mobile.
        </div>
      ) : null}

      {status?.problem && (
        <p
          role="alert"
          className="whitespace-pre-wrap break-words rounded-lg bg-amber-500/10 p-3 text-[12px] leading-relaxed text-amber-500 select-text"
        >
          {status.problem}
        </p>
      )}
      {!invite && error && (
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

      {status?.enabled ? (
        <section
          aria-label="Ante Orchestrator on your phone"
          className="flex flex-col gap-2 rounded-lg border border-content/10 px-3 py-3"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 text-[13px]">
              <p className="font-medium text-content/80">
                Let your phone talk to your Ante Orchestrator
              </p>
              <p className="text-[12px] text-content/45">
                {status.operatorLink
                  ? "On. Over Tailscale only."
                  : "Off. Your phone cannot reach the Ante Orchestrator, its alerts or its approvals."}
              </p>
            </div>
            {status.operatorLink ? (
              <button
                className={quiet}
                disabled={busy}
                onClick={() =>
                  void act(() =>
                    invoke("mobile_set_operator_link", { enabled: false }),
                  )
                }
              >
                Turn off
              </button>
            ) : (
              <button
                className={button}
                disabled={busy || confirmingLink}
                onClick={() => setConfirmingLink(true)}
              >
                Turn on
              </button>
            )}
          </div>
          {confirmingLink && !status.operatorLink ? (
            <div
              role="alertdialog"
              aria-label="Confirm Ante Orchestrator on your phone"
              className="flex flex-col gap-2 rounded-lg bg-content/3 p-3 text-[12px] leading-relaxed text-content/65"
            >
              <p>
                Your paired phone will be able to message your Ante Orchestrator,
                receive its alerts, and approve or deny what it asks. Anything a
                phone message starts runs with at most Auto, which can run
                commands without asking. Deleting, pushing, pull requests, syncing, full access, running
                habits or automations and changing souls or habits always wait
                for you here.
              </p>
              <div className="flex gap-1">
                <button
                  className={button}
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await invoke("mobile_set_operator_link", { enabled: true });
                      setConfirmingLink(false);
                    })
                  }
                >
                  Turn on
                </button>
                <button
                  className={quiet}
                  disabled={busy}
                  onClick={() => setConfirmingLink(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}
      {status ? (
        <section
          aria-label="Keep this Mac awake for phone turns"
          className="flex items-center justify-between gap-3 rounded-lg border border-content/10 px-3 py-3"
        >
          <div className="min-w-0 text-[13px]">
            <p className="font-medium text-content/80">Keep this Mac awake for phone turns</p>
            <p className="text-[12px] text-content/45">
              {status.keepAwake === true
                ? "On. While a turn started from your phone is running, this Mac will not go to sleep on its own. It can sleep again once the turn ends. A closed lid or a manual sleep still sleeps it."
                : "Off. A sleeping Mac cannot run phone turns: the phone will say the desktop is asleep or offline until it wakes. A turn in progress when it sleeps ends as outcome unknown."}
            </p>
          </div>
          <button
            className={status.keepAwake === true ? quiet : button}
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await invoke("mobile_set_keep_awake", { enabled: status.keepAwake !== true });
              })
            }
          >
            {status.keepAwake === true ? "Let it sleep" : "Keep awake"}
          </button>
        </section>
      ) : null}
      {status ? (
        <section
          aria-label="Sandbox phone turns"
          className="flex flex-col gap-2 rounded-lg border border-content/10 px-3 py-3"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 text-[13px]">
              <p className="font-medium text-content/80">Sandbox phone turns</p>
              <p className="text-[12px] text-content/45">
                {status.sandboxPhoneTurns === false
                  ? "Off. A paired phone acts as you: its turns can change any file you can, use your keychain and read other processes."
                  : "On. A phone turn runs in a macOS sandbox: it can only change its project folder, and cannot reach your keychain, Ante's data, other projects or instruction files outside the project."}
              </p>
            </div>
            {status.sandboxPhoneTurns === false ? (
              <button
                className={button}
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await invoke("mobile_set_sandbox_phone_turns", { enabled: true });
                    await refreshPhoneSandbox();
                  })
                }
              >
                Turn on
              </button>
            ) : (
              <button
                className={quiet}
                disabled={busy || confirmingSandboxOff}
                onClick={() => setConfirmingSandboxOff(true)}
              >
                Turn off
              </button>
            )}
          </div>
          <div className="flex flex-col gap-2 border-t border-content/10 pt-2">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 text-[13px]">
                <p className="font-medium text-content/80">Claude for phone turns</p>
                <p className="text-[12px] text-content/45">
                  {accountSignInBuilt() ? null : "Not available in this version."}
                  {!accountSignInBuilt() ? null : claudeTokenSet === false || editingClaudeToken
                    ? "Run `claude setup-token` in a terminal and paste the token here." : null}
                  {!accountSignInBuilt() ? null : claudeTokenSet === null ? " Checking Keychain…"
                    : claudeTokenSet === "unavailable" ? " Keychain access is unavailable."
                    : claudeTokenSet ? " A token is saved in your login keychain." : " No token is saved."}
                </p>
              </div>
              {claudeTokenSet === true && !editingClaudeToken ? (
                <div className="flex gap-1">
                  <button className={quiet} disabled={busy} onClick={() => setEditingClaudeToken(true)}>
                    Replace
                  </button>
                  <button
                    className={quiet}
                    disabled={busy}
                    onClick={async () => {
                      if (!(await askFirst("Remove the token from your keychain? To use it again you have to enter it again.", "Remove"))) return;
                      void act(async () => {
                        await invoke("claude_phone_token_remove");
                        setClaudeTokenSet(false);
                      }, setTokenError);
                    }}
                  >
                    Remove
                  </button>
                </div>
              ) : null}
            </div>
            {claudeTokenSet === "unavailable" ? (
              <button className={`${quiet} self-start`} disabled={busy} onClick={() =>
                void act(async () => setClaudeTokenSet(await invoke<boolean>("claude_phone_token_status")), setTokenError)
              }>Retry Keychain access</button>
            ) : null}
            {accountSignInBuilt() && (claudeTokenSet === false || editingClaudeToken) ? (
              <div className="flex gap-1">
                <input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="Claude token for phone turns"
                  className={input}
                  value={claudeToken}
                  readOnly={busy}
                  onChange={(event) => setClaudeToken(event.target.value)}
                />
                <button
                  className={button}
                  disabled={busy || claudeToken.trim() === ""}
                  onClick={() =>
                    void act(async () => {
                      await invoke("claude_phone_token_save", { token: claudeToken });
                      setClaudeToken("");
                      setEditingClaudeToken(false);
                      setClaudeTokenSet(true);
                    }, setTokenError)
                  }
                >
                  Save
                </button>
              </div>
            ) : null}
            {accountSignInBuilt() && claudeTokenSet === false ? (
              <button className={`${quiet} self-start`} disabled={busy} onClick={() =>
                void act(async () => {
                  await invoke("claude_phone_token_import");
                  setClaudeToken("");
                  setClaudeTokenSet(true);
                }, setTokenError)
              }>Import from the previous version via Keychain…</button>
            ) : null}
            {tokenError && <p role="alert" className="text-xs text-red-400">{tokenError}</p>}
          </div>
          {confirmingSandboxOff && status.sandboxPhoneTurns !== false ? (
            <div
              role="alertdialog"
              aria-label="Confirm turning the phone sandbox off"
              className="flex flex-col gap-2 rounded-lg bg-content/3 p-3 text-[12px] leading-relaxed text-content/65"
            >
              <p>
                Without the sandbox a paired phone can run commands as you on
                this Mac, up to auto mode: change files anywhere you can
                (including AGENTS.md files later turns read), replace login
                keychain items, and read other processes' environments. Only do
                this for phones you own.
              </p>
              <div className="flex gap-1">
                <button
                  className={button}
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await invoke("mobile_set_sandbox_phone_turns", { enabled: false });
                      await refreshPhoneSandbox();
                      setConfirmingSandboxOff(false);
                    })
                  }
                >
                  Turn the sandbox off
                </button>
                <button
                  className={quiet}
                  disabled={busy}
                  onClick={() => setConfirmingSandboxOff(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}
      {status?.enabled ? <OperatorApprovals /> : null}

      {status ? (
        <div className="flex flex-col gap-3 text-[12px] leading-relaxed text-content/45">
          <p>
            Install Tailscale on this Mac and on your iPhone, sign in to the
            same account, then pair. Your phone reaches this Mac at its tailnet
            address from anywhere. There are two modes. "Tailscale only" listens
            on the tailnet address alone. "Tailscale + local network" also
            accepts a phone on the same Wi-Fi without Tailscale. Until you
            choose, Ante picks Tailscale only when this Mac has a Tailscale
            address when it starts, and Tailscale + local network otherwise,
            so a Mac without Tailscale still works. Your choice is then saved.
          </p>
          <label className="flex flex-col gap-1.5 text-content/65">
            Listen on
            <select
              aria-label="Listen on"
              className={input}
              value={status.listenMode ?? "tailscale+lan"}
              disabled={busy}
              onChange={(event) =>
                void act(() =>
                  configure(
                    status.enabled,
                    status.openRouter,
                    event.target.value as ListenMode,
                  ),
                )
              }
            >
              <option value="tailscale">Tailscale only</option>
              <option value="tailscale+lan">Tailscale + local network</option>
            </select>
          </label>
        </div>
      ) : null}

      {status ? (
        <details className="text-[12px] text-content/45">
          <summary className="cursor-pointer">Connect away from home</summary>
          <div className="mt-4 flex flex-col gap-3 leading-relaxed">
            <p>
              Phones reach this desktop over Tailscale, wherever they are. Keep
              the desktop awake.
            </p>
            {status.routerAllowed === true ? (
              <>
                <label className="flex items-center gap-2 text-[13px] text-content/70">
                  <input
                    type="checkbox"
                    checked={status.openRouter}
                    disabled={busy}
                    onChange={(event) =>
                      void act(() =>
                        configure(status.enabled, event.target.checked),
                      )
                    }
                  />
                  Open the router port automatically
                </label>
                <p>{status.routerStatus}</p>
              </>
            ) : null}
            <div className="flex flex-col gap-1.5 text-content/65">
              Remote address
              <div className="flex gap-2">
                <input
                  type="text"
                  aria-label="Remote address"
                  className={input}
                  value={remote}
                  onChange={(event) => setTypedRemote(event.target.value)}
                  placeholder="MagicDNS name or 100.x address, optionally :port"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <button
                  className={`${button} shrink-0`}
                  disabled={busy || remote.trim() === status.remoteAddress}
                  onClick={() =>
                    void act(() => configure(status.enabled, status.openRouter))
                  }
                >
                  Save
                </button>
              </div>
            </div>
            <p>
              Use this for the MagicDNS name or the 100.x Tailscale address of
              this Mac. Public addresses are refused. Set the address before
              making a pairing code.
            </p>
          </div>
        </details>
      ) : null}
    </div>
  );
}
