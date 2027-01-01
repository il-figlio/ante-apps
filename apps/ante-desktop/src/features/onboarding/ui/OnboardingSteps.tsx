import { accountSignInBuilt } from "../../../shared/lib/accountSignIn";
import { useEffect, useState, type ReactNode } from "react";
import { OPEN_ANTE_ACCOUNTS_EVENT, takeAnteAccountsFocus } from "../../ante/anteEvents";
import { AnteAccountsPanel } from "../../ante/ui/AnteAccountsPanel";
import { SmallButton } from "../../ante/ui/primitives";
import { useAnteAuth } from "../../ante/ui/useAnteAuth";
import { homeDir } from "../../../platform/tauri/fs";
import { prettyCwd } from "../../../shared/lib/paths";
import {
  anteInstallCommand,
  installAnte,
  pickOnboardingFolder,
  setOnboardingWorkspace,
} from "../model/onboardingApi";
import {
  DEFAULT_INSTALL_DIR,
  defaultWorkspace,
  type EnginePlan,
} from "../model/onboardingFlow";
import {
  summarizeReadiness,
  type ReadinessItem,
  type ReadinessStatus,
} from "../model/readiness";

const primaryButton =
  "rounded-md bg-content px-3.5 py-1.5 text-[12px] font-medium text-background-base transition-transform duration-150 hover:opacity-90 active:scale-[0.96] disabled:opacity-40";

/** The one main action of a step; `data-primary` lets tests count them. */
export function PrimaryButton(props: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      data-primary="true"
      {...props}
      className={`${primaryButton} ${props.className ?? ""}`}
    />
  );
}

export function StepFrame({
  title,
  description,
  children,
  footer,
}: {
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  footer: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-5" aria-label={title}>
      <div>
        <h1 className="text-[18px] font-semibold tracking-tight text-content">{title}</h1>
        {description ? (
          <p className="mt-1.5 text-[12px] leading-relaxed text-content/55">{description}</p>
        ) : null}
      </div>
      {children}
      <div className="flex items-center justify-end gap-2">{footer}</div>
    </section>
  );
}

function PathRow({
  label,
  value,
  onChoose,
  disabled,
}: {
  label: string;
  value: string;
  onChoose: () => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-center gap-3 rounded-md border border-stroke bg-content/5 px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="text-[10px] font-medium uppercase tracking-wide text-content/40">
          {label}
        </div>
        <div className="mt-0.5 truncate font-mono text-[12px] text-content" title={value}>
          {value}
        </div>
      </div>
      <SmallButton disabled={disabled} onClick={onChoose}>
        Choose…
      </SmallButton>
    </div>
  );
}

function ErrorLine({ message }: { message: string | null }) {
  return message ? (
    <p role="alert" className="text-[11px] leading-relaxed text-content/70">
      {message}
    </p>
  ) : null;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** "14.7 MB" */
export function formatDownloadSize(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** The engine step's view of the ante.run release lookup. */
export interface ReleaseLookup {
  loading: boolean;
  error: string | null;
  /** Archive size in bytes, once looked up. */
  size: number | null;
  retry: () => void;
}

/**
 * Antigma's own installer, for users who prefer Terminal (and the only route
 * where the app cannot install). "Check again" looks for the new install.
 */
function TerminalInstall({
  command,
  onRecheck,
  disabled,
}: {
  command: string;
  onRecheck?: () => Promise<boolean>;
  disabled?: boolean;
}) {
  const [note, setNote] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const copy = () => {
    void navigator.clipboard
      ?.writeText(command)
      .then(() => setNote("Copied. Paste it into Terminal, then check again."))
      .catch(() => setNote("Select the command and copy it."));
  };
  const recheck = async () => {
    if (!onRecheck) return;
    setChecking(true);
    setNote(null);
    try {
      if (!(await onRecheck())) setNote("No ante found yet. Finish the install in Terminal, then check again.");
    } catch (e) {
      setNote(errorText(e));
    } finally {
      setChecking(false);
    }
  };
  return (
    <div className="flex flex-col gap-1.5" data-testid="terminal-install">
      <div className="text-[11px] text-content/55">Or install it yourself in Terminal:</div>
      <div className="flex items-center gap-2 rounded-md border border-stroke bg-content/5 px-3 py-2">
        <code className="min-w-0 flex-1 select-text truncate font-mono text-[11px] text-content" title={command}>
          {command}
        </code>
        <SmallButton disabled={disabled} onClick={copy}>
          Copy
        </SmallButton>
        {onRecheck ? (
          <SmallButton disabled={disabled || checking} onClick={() => void recheck()}>
            {checking ? "Checking…" : "Check again"}
          </SmallButton>
        ) : null}
      </div>
      {note ? <p className="text-[11px] leading-relaxed text-content/55">{note}</p> : null}
    </div>
  );
}

export interface EngineResult {
  installed: boolean;
  anteBin?: string;
  version?: string;
}

/**
 * "Make ante available in Terminal" puts the install folder on PATH, so it is
 * only offered for the default `~/.ante/bin`; a user-chosen folder (say
 * ~/Downloads) would make anything dropped there runnable. The backend
 * enforces the same rule.
 */
export function terminalSetupOffered(dest: string | null, home?: string | null): boolean {
  if (dest === null) return true;
  const normalize = (path: string) => path.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  let trimmed = normalize(dest);
  if (trimmed === "") return true;
  // The folder picker returns an absolute path: `/Users/me/.ante/bin` is
  // the same folder as `~/.ante/bin`.
  const root = home ? normalize(home) : "";
  if (root && (trimmed === root || trimmed.startsWith(`${root}/`)))
    trimmed = `~${trimmed.slice(root.length)}`;
  else if (!root) trimmed = trimmed.replace(/^\/(?:Users|home)\/[^/]+(?=\/)/, "~");
  return trimmed === DEFAULT_INSTALL_DIR;
}

export function EngineStep({
  plan,
  onContinue,
  onSkip,
  release,
  onRecheck,
  installCommand = anteInstallCommand(),
}: {
  plan: EnginePlan;
  /** `installed` is true when this step put a binary in place. */
  onContinue: (result: EngineResult) => void;
  onSkip: () => void;
  /** The ante.run lookup behind `plan`'s latest version. */
  release?: ReleaseLookup;
  /** Re-detects ante after a Terminal install; true when one was found. */
  onRecheck?: () => Promise<boolean>;
  installCommand?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dest, setDest] = useState<string | null>(null);
  const [addToPath, setAddToPath] = useState(false);
  const [home, setHome] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void homeDir()
      .then((path) => !cancelled && setHome(path))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const install = async (target: string | null, path: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const result = await installAnte({ dest: target, addToPath: path });
      onContinue({ installed: true, anteBin: result.anteBin, version: result.version });
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  if (plan.kind === "use") {
    return (
      <StepFrame
        title="Your ante engine"
        description="Ante Desktop runs your sessions with the ante CLI."
        footer={
          <>
            {plan.upgradeTo ? (
              <SmallButton disabled={busy} onClick={() => void install(null, false)}>
                {busy ? "Upgrading…" : `Upgrade to ${plan.upgradeTo}`}
              </SmallButton>
            ) : null}
            <PrimaryButton disabled={busy} onClick={() => onContinue({ installed: false })}>
              Continue
            </PrimaryButton>
          </>
        }
      >
        <div className="rounded-md border border-stroke bg-content/5 px-3 py-2.5 text-[12px] text-content">
          Using ante{plan.version ? ` ${plan.version}` : ""} at{" "}
          <span className="font-mono text-content/80" title={plan.path}>
            {prettyCwd(plan.path)}
          </span>
        </div>
        {plan.upgradeTo ? (
          <p className="text-[11px] leading-relaxed text-content/55">
            A newer ante ({plan.upgradeTo}) is available from ante.run. Upgrading installs it to{" "}
            <span className="font-mono">{DEFAULT_INSTALL_DIR}</span> and never deletes the ante it
            replaces. <span className="font-mono">ante update</span> in Terminal does the same.
          </p>
        ) : null}
        <ErrorLine message={error} />
      </StepFrame>
    );
  }

  if (plan.kind === "unavailable") {
    return (
      <StepFrame
        title="Your ante engine"
        description="No ante CLI was found on this machine. Install it with Antigma's installer, then check again, or continue now and Ante Desktop will pick it up later."
        footer={<PrimaryButton onClick={onSkip}>Continue without ante</PrimaryButton>}
      >
        <TerminalInstall command={installCommand} onRecheck={onRecheck} />
      </StepFrame>
    );
  }

  const shown = dest ?? DEFAULT_INSTALL_DIR;
  const pathOffered = terminalSetupOffered(dest, home);
  const size = release?.size ? ` (${formatDownloadSize(release.size)})` : "";
  return (
    <StepFrame
      title="Install the ante engine"
      description={`Downloads ante${plan.latestVersion ? ` ${plan.latestVersion}` : ""}${size} from ante.run, Antigma's official release. It is checked against the published SHA-256 and Antigma's Apple signature, then copied into a folder you control.`}
      footer={
        <>
          <SmallButton disabled={busy} onClick={onSkip}>
            Skip
          </SmallButton>
          <PrimaryButton
            disabled={busy}
            onClick={() => void install(dest, pathOffered && addToPath)}
          >
            {busy ? "Downloading…" : "Install"}
          </PrimaryButton>
        </>
      }
    >
      <PathRow
        label="Install to"
        value={shown}
        disabled={busy}
        onChoose={() =>
          void pickOnboardingFolder("Choose where to install ante").then((p) => {
            if (p) {
              setDest(p);
              if (!terminalSetupOffered(p, home)) setAddToPath(false);
            }
          })
        }
      />
      {pathOffered ? (
        <label className="flex cursor-pointer items-start gap-2 text-[12px] text-content">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={addToPath}
            disabled={busy}
            onChange={(e) => setAddToPath(e.target.checked)}
          />
          <span>
            Make ante available in Terminal
            <span className="block text-[11px] text-content/45">
              Adds a marked line to your shell profile. You can remove it later.
            </span>
          </span>
        </label>
      ) : (
        <p data-testid="path-setup-unavailable" className="text-[11px] leading-relaxed text-content/55">
          Terminal setup is only offered for <span className="font-mono">{DEFAULT_INSTALL_DIR}</span>:
          adding another folder to your PATH would run anything placed in it.{" "}
          <button
            type="button"
            className="underline underline-offset-2 hover:text-content"
            disabled={busy}
            onClick={() => setDest(null)}
          >
            Use {DEFAULT_INSTALL_DIR}
          </button>
        </p>
      )}
      {release?.error ? (
        <div className="flex items-center gap-2">
          <ErrorLine message={`Could not look up the current release: ${release.error}`} />
          <SmallButton disabled={busy || release.loading} onClick={release.retry}>
            Retry
          </SmallButton>
        </div>
      ) : null}
      <TerminalInstall command={installCommand} onRecheck={onRecheck} disabled={busy} />
      <ErrorLine message={error} />
    </StepFrame>
  );
}

export function WorkspaceStep({
  initial,
  onBack,
  onContinue,
}: {
  initial: string | null;
  onBack: () => void;
  onContinue: (workspaceRoot: string) => void;
}) {
  const [path, setPath] = useState<string | null>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (path) return;
    let live = true;
    void homeDir()
      .then((home) => {
        if (live) setPath((cur) => cur ?? defaultWorkspace(home));
      })
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [path]);

  const save = async () => {
    if (!path) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await setOnboardingWorkspace(path);
      onContinue(saved.workspaceRoot);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <StepFrame
      title="Choose your workspace"
      description="New projects and notes live in this folder. It is created if it does not exist."
      footer={
        <>
          <SmallButton disabled={busy} onClick={onBack}>
            Back
          </SmallButton>
          <PrimaryButton disabled={busy || !path} onClick={() => void save()}>
            {busy ? "Saving…" : "Continue"}
          </PrimaryButton>
        </>
      }
    >
      <PathRow
        label="Workspace folder"
        value={path ? prettyCwd(path) : "~/Ante"}
        disabled={busy}
        onChoose={() =>
          void pickOnboardingFolder("Choose your workspace folder", path ?? undefined).then((p) => {
            if (p) setPath(p);
          })
        }
      />
      <ErrorLine message={error} />
    </StepFrame>
  );
}

export function AccountStep({
  onBack,
  onContinue,
}: {
  onBack: () => void;
  /** `openAccounts`: the user asked for the full Accounts settings, which can only open once the app is up. */
  onContinue: (result: { openAccounts: boolean; providerId?: string }) => void;
}) {
  const { view } = useAnteAuth();
  // "Manage accounts…" and API-key "Connect" in the panel ask the shell to open
  // Settings. The shell is not mounted yet, so catch the request here and
  // carry it through to the moment the app opens.
  const [accountsRequest, setAccountsRequest] = useState<{ providerId?: string } | null>(null);
  const wantsSettings = accountsRequest !== null;
  useEffect(() => {
    const onRequest = () => {
      const providerId = takeAnteAccountsFocus();
      setAccountsRequest(providerId ? { providerId } : {});
    };
    window.addEventListener(OPEN_ANTE_ACCOUNTS_EVENT, onRequest);
    return () => window.removeEventListener(OPEN_ANTE_ACCOUNTS_EVENT, onRequest);
  }, []);
  const label = wantsSettings
    ? "Continue, then open Accounts"
    : view.hasUsableRoute
      ? "Continue"
      : "Skip for now";
  return (
    <StepFrame
      title="Connect a provider"
      description={
        accountSignInBuilt()
          ? "Use your OpenAI or Anthropic subscription, sign in to Antix, or add an API key. You can also connect later in Settings."
          : "Add an API key or sign in to Antix. You can also connect later in Settings."
      }
      footer={
        <>
          <SmallButton onClick={onBack}>Back</SmallButton>
          <PrimaryButton onClick={() => onContinue({ openAccounts: wantsSettings, ...accountsRequest })}>
            {label}
          </PrimaryButton>
        </>
      }
    >
      <div className="overflow-hidden rounded-md border border-stroke bg-content/5">
        <AnteAccountsPanel cwd="~" defaultOpen onNavigate={() => {}} />
      </div>
      {wantsSettings ? (
        <p role="status" className="text-[11px] leading-relaxed text-content/60">
          Other providers and API keys are managed in Settings. Accounts opens as soon as setup
          finishes.
        </p>
      ) : null}
    </StepFrame>
  );
}

const STATUS_WORD: Record<ReadinessStatus, string> = {
  ready: "Ready",
  attention: "Needs attention",
  unknown: "Not checked",
};

export function ReadinessList({ items }: { items: ReadinessItem[] | null }) {
  if (!items) {
    return (
      <p role="status" className="text-[12px] text-content/55">
        Checking your setup…
      </p>
    );
  }
  const counts = summarizeReadiness(items);
  return (
    <div className="flex flex-col gap-2">
      <p role="status" className="text-[11px] text-content/55">
        {counts.attention + counts.unknown === 0
          ? "Everything is ready."
          : `${counts.ready} of ${items.length} ready. Nothing here blocks opening the app.`}
      </p>
      <ul className="flex flex-col divide-y divide-stroke rounded-md border border-stroke bg-content/5">
        {items.map((item) => (
          <li key={item.id} className="flex flex-col gap-0.5 px-3 py-2" data-readiness={item.id}>
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-[12px] text-content">{item.label}</span>
              <span
                className={`shrink-0 text-[10px] font-medium uppercase tracking-wide ${
                  item.status === "ready" ? "text-content/40" : "text-content"
                }`}
              >
                {STATUS_WORD[item.status]}
              </span>
            </div>
            <div className="truncate text-[11px] text-content/55" title={item.detail}>
              {item.detail}
            </div>
            {item.fix ? (
              <div className="text-[11px] leading-relaxed text-content/70">{item.fix}</div>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function DoneStep({
  readiness,
  busy,
  error,
  onFinish,
  onContinueAnyway,
}: {
  /** null while the checks run. */
  readiness: ReadinessItem[] | null;
  busy: boolean;
  error: string | null;
  onFinish: () => void;
  /** Offered after a failed finish so a stuck backend can never block the app. */
  onContinueAnyway?: () => void;
}) {
  return (
    <StepFrame
      title="You're set"
      description="Here is what is ready on this Mac. Everything can be changed later in Settings."
      footer={
        <>
          {error && onContinueAnyway ? (
            <SmallButton disabled={busy} onClick={onContinueAnyway}>
              Continue anyway
            </SmallButton>
          ) : null}
          <PrimaryButton disabled={busy} onClick={onFinish}>
            {busy ? "Opening…" : error ? "Try again" : "Open Ante"}
          </PrimaryButton>
        </>
      }
    >
      <ReadinessList items={readiness} />
      <ErrorLine message={error} />
    </StepFrame>
  );
}

/** Shown in a later window while the first window is still setting up. */
export function WaitStep({ onTakeOver }: { onTakeOver: () => void }) {
  return (
    <StepFrame
      title="Finishing setup in your other window"
      description="Ante is being set up in your first window. This window opens on its own as soon as that is done."
      footer={<PrimaryButton onClick={onTakeOver}>Set up in this window instead</PrimaryButton>}
    />
  );
}
