import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { join, resourceDir } from "@tauri-apps/api/path";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useState, type ReactNode } from "react";
import mitLicense from "../../../../LICENSE?raw";
import projectNotice from "../../../../NOTICE?raw";
import apacheLicense from "../../../../licenses/LICENSE-APACHE-2.0?raw";
import { revealPath } from "../../../platform/tauri/fs";
import {
  loadNodeStatus,
  loadOnboardingState,
  type NodeStatus,
} from "../../onboarding/model/onboardingApi";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { Loader, RefreshCw } from "../../../shared/ui/icons";
import type { UpdateController, UpdateState } from "../../updates/model/updateMachine";
import { getUpdateController } from "../../updates/model/updatePlugin";
import { useUpdateState } from "../../updates/model/useUpdates";
import { manualCheckMessage } from "../../updates/model/manualCheck";

/**
 * Where release builds are published. `null` hides the link; set it to the
 * download or release-notes page when there is one.
 */
export const RELEASES_URL: string | null = null;

/** Finder opens the complete bundle, including covered source and third-party notices. */
export const LICENSES_RESOURCE = "licenses";

// The pinned NOTICE opens with the original project name. Use the same credit
// and unabridged texts in Settings > General > Licenses as in the bundle.
const [originalProject] = projectNotice.trimStart().split(/\s+/, 1);
const licenseTexts = [
  [originalProject + " (MIT)", mitLicense],
  ["Original additions (Apache-2.0)", apacheLicense],
  ["Project notices, including optional components", projectNotice],
] as const;

function LicenseDisclosure() {
  return (
    <details className="pt-1 text-content/80">
      <summary className="cursor-pointer font-medium">Full licenses and notices</summary>
      <div
        role="region"
        aria-label="License texts and notices"
        tabIndex={0}
        className="mt-2 max-h-64 select-text space-y-4 overflow-y-auto rounded-md border border-content/10 p-3"
      >
        {licenseTexts.map(([title, text]) => (
          <section key={title}>
            <h4 className="font-medium">{title}</h4>
            <pre className="mt-1 whitespace-pre-wrap font-sans [overflow-wrap:anywhere]">{text}</pre>
          </section>
        ))}
      </div>
    </details>
  );
}

/** Same markup as SettingsView's private `Row`, so the About group stays uniform. */
function AboutRow({
  id,
  label,
  description,
  children,
}: {
  id?: string;
  label: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div
      id={id ? `setting-${id}` : undefined}
      data-setting-id={id}
      className="settings-row flex items-start gap-6 border-b border-content/5 px-4 py-3.5 last:border-b-0"
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-content">{label}</div>
        {description ? (
          <div className="mt-1 text-[12px] leading-relaxed text-content/45">
            {description}
          </div>
        ) : null}
      </div>
      {children ? (
        <div className="settings-row-control flex min-w-0 max-w-[60%] shrink-0 flex-wrap items-center justify-end gap-2">
          {children}
        </div>
      ) : null}
    </div>
  );
}

function nodeLabel(node: NodeStatus | null): string {
  if (!node) return "checking…";
  if (!node.available) return "not found";
  return node.bundled ? "bundled" : "system";
}

export function AboutSection({
  showVersion = true,
  onOpenWhatsNew,
}: {
  /** Pass false to leave out the version row. */
  showVersion?: boolean;
  /** Shows a "What's new" button on the version row. */
  onOpenWhatsNew?: (version: string) => void;
}) {
  const [appVersion, setAppVersion] = useState("…");
  const [identity, setIdentity] = useState<{ build?: string; commit?: string }>();
  const [anteVersion, setAnteVersion] = useState<string | null | undefined>(
    undefined,
  );
  const [node, setNode] = useState<NodeStatus | null>(null);
  const [licensesPath, setLicensesPath] = useState<string | null>(null);
  const [revealError, setRevealError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void getVersion()
      .then((v) => !cancelled && setAppVersion(v))
      .catch(() => !cancelled && setAppVersion("unknown"));
    void invoke<{ build?: string; commit?: string }>("updater_info")
      .then((info) => !cancelled && setIdentity(info))
      .catch(() => {});
    void loadOnboardingState()
      .then((state) => {
        if (cancelled) return;
        setAnteVersion(state.detected.version ?? state.installedVersion);
      })
      .catch(() => !cancelled && setAnteVersion(null));
    void loadNodeStatus()
      .then((n) => !cancelled && setNode(n))
      .catch(() => !cancelled && setNode({ available: false, bundled: false, path: null }));
    void resourceDir()
      .then((dir) => join(dir, LICENSES_RESOURCE))
      .then((p) => !cancelled && setLicensesPath(p))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const anteText =
    anteVersion === undefined
      ? "checking…"
      : anteVersion
        ? anteVersion
        : "not found";

  return (
    <>
      {showVersion ? (
        <AboutRow
          id="update"
          label="Version"
          description={
            <ul className="space-y-0.5">
              <li>Ante Desktop {appVersion}{identity?.build && ` (build ${identity.build})`}</li>
              {identity?.commit && <li className="select-text">Commit {identity.commit}</li>}
              <li>Ante CLI {anteText}</li>
              <li>Node {nodeLabel(node)}</li>
            </ul>
          }
        >
          {onOpenWhatsNew && appVersion !== "…" && appVersion !== "unknown" ? (
            <SecondaryButton onClick={() => onOpenWhatsNew(appVersion)}>What's new</SecondaryButton>
          ) : null}
          {RELEASES_URL ? (
            <SecondaryButton
              onClick={() => void openUrl(RELEASES_URL).catch(() => {})}
            >
              Releases
            </SecondaryButton>
          ) : null}
        </AboutRow>
      ) : null}
      <AboutRow
        id="licenses"
        label="Licenses"
        description={
          <ul className="space-y-0.5">
            <li>Ante Desktop · Antigma.</li>
            <li>
              Includes {originalProject} (MIT, © 2026 Nick). Original additions are licensed under Apache-2.0.
            </li>
            <li>Ante CLI is installed separately under Antigma’s Binary Preview Terms.</li>
            <li>
              Third-party notices and MPL-2.0 covered source are included with this build.
            </li>
            <li>Optional extensions carry their own licenses and source.</li>
            <li><LicenseDisclosure /></li>
          </ul>
        }
      >
        {licensesPath ? (
          <SecondaryButton
            onClick={() => {
              setRevealError(false);
              void revealPath(licensesPath).catch(() => setRevealError(true));
            }}
          >
            Show licenses in Finder
          </SecondaryButton>
        ) : null}
        {revealError ? (
          <span role="status" className="text-[12px] text-content/55">
            License folder not found in this build.
          </span>
        ) : null}
      </AboutRow>
      <UpdatesSection />
      <FreezeRecoveryRow />
    </>
  );
}

const CHANNEL_LABEL = { stable: "Stable", owner: "Owner" } as const;

/** "just now", "12 minutes ago", ... for the "Last checked" line. Pure. */
export function lastCheckedText(at: number | null, now: number): string {
  if (at === null) return "never";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  return new Date(at).toLocaleDateString();
}

export function updatesStatusText(state: UpdateState, now: number): string {
  switch (state.phase) {
    case "disabled":
    case "managed":
      return state.disabledReason ?? "Updates are off in this build.";
    case "checking":
      return "Checking…";
    case "downloading":
      return `Downloading ${state.available?.version ?? "the update"}${state.progress != null ? ` (${state.progress}%)` : "…"}`;
    case "installing":
      return "Installing, restarting…";
    case "available":
      return `Version ${state.available?.version} is available. Install it from the banner, or turn on "Install on quit".`;
    case "error":
      return `Could not check: ${state.lastError ?? "unknown error"}`;
    case "current":
      return `Last checked: ${lastCheckedText(state.lastChecked, now)}. ${manualCheckMessage(state)}`;
    default:
      return `Last checked: ${lastCheckedText(state.lastChecked, now)}${state.lastError ? `. ${state.lastError}` : ""}`;
  }
}

function Switch({ label, checked, disabled, onToggle }: { label: string; checked: boolean; disabled?: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={onToggle}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${checked ? "bg-accent" : "bg-content/20"}`}
    >
      <span className={`absolute top-0.5 size-4 rounded-full bg-white transition-[left] ${checked ? "left-4.5" : "left-0.5"}`} />
    </button>
  );
}

/** Settings > About > Updates: channel, last checked, "Check now", and the automatic-check and install-on-quit switches. */
export function UpdatesSection({ controller = getUpdateController() }: { controller?: UpdateController }) {
  const state = useUpdateState(controller);
  const off = state.phase === "disabled" || state.phase === "managed";
  const busy = state.phase === "checking" || state.phase === "downloading" || state.phase === "installing";
  useEffect(() => {
    void controller.start();
  }, [controller]);
  return (
    <>
      <div className="border-b border-content/5 px-4 pb-1 pt-4 text-[11px] font-medium uppercase tracking-wide text-content/40">Updates</div>
      <AboutRow
        id="updates"
        label={
          <span className="flex items-baseline gap-2">
            Channel
            <span className="font-mono text-[12px] text-content/45">{state.channel ? CHANNEL_LABEL[state.channel] : "none"}</span>
          </span>
        }
        description={updatesStatusText(state, Date.now())}
      >
        <SecondaryButton onClick={() => void controller.checkNow()} disabled={off || busy}>
          {state.phase === "checking" ? <Loader className="size-3.5 animate-spin" aria-hidden /> : <RefreshCw className="size-3.5" strokeWidth={1.75} aria-hidden />}
          Check now
        </SecondaryButton>
      </AboutRow>
      <AboutRow id="updates-auto" label="Check for updates automatically" description="Checks when Ante Desktop opens and every few hours after. It only asks the update server whether a newer version exists; nothing is installed without your click.">
        <Switch label="Check for updates automatically" checked={state.autoCheck} disabled={off} onToggle={() => controller.setAutoCheck(!state.autoCheck)} />
      </AboutRow>
      <AboutRow id="updates-on-quit" label="Install on quit" description="When an update is waiting and you quit, install it first. Off by default. Quitting can take a minute while it downloads.">
        <Switch label="Install on quit" checked={state.installOnQuit} disabled={off} onToggle={() => controller.setInstallOnQuit(!state.installOnQuit)} />
      </AboutRow>
    </>
  );
}

export function FreezeRecoveryRow() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void invoke<boolean>("app_freeze_recovery_enabled")
      .then((on) => !cancelled && setEnabled(on))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, []);

  const toggle = () => {
    if (enabled === null) return;
    const next = !enabled;
    setFailed(false);
    setEnabled(next);
    void invoke("app_set_freeze_recovery", { enabled: next }).catch(() => {
      setEnabled(!next);
      setFailed(true);
    });
  };

  return (
    <AboutRow
      id="freeze-recovery"
      label="Recover from freezes automatically"
      description="If the window stops responding for about a minute, Ante Desktop restarts itself and tells you why. Turn this off to keep a frozen window for debugging."
    >
      {failed ? (
        <span role="status" className="text-[12px] text-content/55">
          Could not change this setting.
        </span>
      ) : null}
      <button
        type="button"
        role="switch"
        aria-label="Recover from freezes automatically"
        aria-checked={enabled === true}
        disabled={enabled === null}
        onClick={toggle}
        className={`relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
          enabled ? "bg-accent" : "bg-content/20"
        }`}
      >
        <span
          className={`absolute top-0.5 size-4 rounded-full bg-white transition-[left] ${
            enabled ? "left-4.5" : "left-0.5"
          }`}
        />
      </button>
    </AboutRow>
  );
}
