import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AntigmaMark } from "./BootSplash";
import {
  AccountStep,
  DoneStep,
  EngineStep,
  WaitStep,
  WorkspaceStep,
  type EngineResult,
} from "./OnboardingSteps";
import {
  anteInstallCommand,
  completeOnboarding,
  loadAnteRelease,
  loadOnboardingState,
  type AnteRelease,
  type OnboardingState,
} from "../model/onboardingApi";
import {
  FLOW_STEPS,
  finishMode,
  planEngine,
  type FlowStep,
} from "../model/onboardingFlow";
import { buildReadiness, type ReadinessItem } from "../model/readiness";
import { probeReadiness } from "../model/readinessProbe";

export interface FinishOptions {
  /** The user asked for the full Accounts settings while signing in. */
  openAccounts?: boolean;
  providerId?: string;
}

/** The full-window shell around every setup screen. */
export function OnboardingFrame({
  step,
  children,
}: {
  /** Highlights progress; omitted for screens outside the step sequence. */
  step?: FlowStep;
  children: ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-[2147482000] flex flex-col overflow-y-auto bg-background-base text-content"
      data-onboarding
    >
      <div data-tauri-drag-region className="h-9 w-full shrink-0" />
      <div className="mx-auto flex w-full max-w-[440px] flex-1 flex-col justify-center gap-8 px-6 pb-16">
        <div className="flex items-center justify-between">
          <div className="w-5" aria-hidden="true">
            <AntigmaMark />
          </div>
          {step ? (
            <ol className="flex items-center gap-1.5" aria-label="Setup progress">
              {FLOW_STEPS.map((s, i) => (
                <li
                  key={s}
                  aria-current={s === step ? "step" : undefined}
                  className={`h-1.5 w-1.5 rounded-full ${
                    FLOW_STEPS.indexOf(step) >= i ? "bg-content/70" : "bg-content/15"
                  }`}
                />
              ))}
            </ol>
          ) : null}
        </div>
        {children}
      </div>
    </div>
  );
}

/** A later window while the first window's onboarding is unfinished. */
export function WaitingForSetup({ onTakeOver }: { onTakeOver: () => void }) {
  return (
    <OnboardingFrame>
      <WaitStep onTakeOver={onTakeOver} />
    </OnboardingFrame>
  );
}

/** First-run setup: engine, workspace, sign-in, then a readiness check. */
export function OnboardingFlow({
  state,
  onFinished,
}: {
  state: OnboardingState;
  onFinished: (opts?: FinishOptions) => void;
}) {
  // Re-read after a Terminal install ("Check again").
  const [current, setCurrent] = useState(state);
  const [release, setRelease] = useState<AnteRelease | null>(null);
  const [releaseLoading, setReleaseLoading] = useState(false);
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const [releaseAttempt, setReleaseAttempt] = useState(0);
  const plan = useMemo(() => planEngine(current, release?.version ?? null), [current, release]);
  const [step, setStep] = useState<FlowStep>("engine");
  const [installed, setInstalled] = useState(false);
  const [engine, setEngine] = useState<{ path: string | null; version: string | null }>(() =>
    plan.kind === "use"
      ? { path: plan.path, version: plan.version }
      : { path: null, version: null },
  );
  const [workspace, setWorkspace] = useState<string | null>(state.workspaceRoot);
  const [finishOptions, setFinishOptions] = useState<FinishOptions>({});
  const [readiness, setReadiness] = useState<ReadinessItem[] | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // What the install button would install (and whether to offer an upgrade).
  useEffect(() => {
    if (!current.install.supported) return;
    let live = true;
    setReleaseLoading(true);
    setReleaseError(null);
    loadAnteRelease()
      .then((r) => live && setRelease(r))
      .catch((e) => live && setReleaseError(e instanceof Error ? e.message : String(e)))
      .finally(() => live && setReleaseLoading(false));
    return () => {
      live = false;
    };
  }, [current.install.supported, releaseAttempt]);

  const recheck = async (): Promise<boolean> => {
    const fresh = await loadOnboardingState();
    setCurrent(fresh);
    const next = planEngine(fresh, release?.version ?? null);
    if (next.kind !== "use") return false;
    setEngine({ path: next.path, version: next.version });
    return true;
  };

  const finish = async () => {
    setFinishing(true);
    setError(null);
    try {
      await completeOnboarding(finishMode({ installed, plan }));
      onFinished(finishOptions);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setFinishing(false);
    }
  };

  // After an install or upgrade the backend holds the authoritative path and
  // default workspace.
  const afterEngine = async (result: EngineResult) => {
    setInstalled(result.installed);
    if (result.installed) {
      setEngine({ path: result.anteBin ?? null, version: result.version ?? null });
      try {
        const fresh = await loadOnboardingState();
        if (fresh.anteBin) setEngine((e) => ({ ...e, path: fresh.anteBin }));
        if (fresh.workspaceRoot) setWorkspace(fresh.workspaceRoot);
      } catch {
        /* keep what the install returned */
      }
    }
    setStep("workspace");
  };

  // Probe once on arrival at the last step; each probe fails soft.
  useEffect(() => {
    if (step !== "done") return;
    let live = true;
    setReadiness(null);
    void probeReadiness({ engine, workspace }).then((input) => {
      if (live) setReadiness(buildReadiness(input));
    });
    return () => {
      live = false;
    };
    // Re-run only when the step changes; engine and workspace are settled by then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  return (
    <OnboardingFrame step={step}>
      {step === "engine" ? (
        <EngineStep
          plan={plan}
          onContinue={(r) => void afterEngine(r)}
          onSkip={() => setStep("workspace")}
          release={{
            loading: releaseLoading,
            error: releaseError,
            size: release?.size ?? null,
            retry: () => setReleaseAttempt((n) => n + 1),
          }}
          onRecheck={recheck}
          installCommand={anteInstallCommand(current.install.scriptUrl)}
        />
      ) : step === "workspace" ? (
        <WorkspaceStep
          initial={workspace}
          onBack={() => setStep("engine")}
          onContinue={(root) => {
            setWorkspace(root);
            setStep("account");
          }}
        />
      ) : step === "account" ? (
        <AccountStep
          onBack={() => setStep("workspace")}
          onContinue={(r) => {
            setFinishOptions(r);
            setStep("done");
          }}
        />
      ) : (
        <DoneStep
          readiness={readiness}
          busy={finishing}
          error={error}
          onFinish={() => void finish()}
          onContinueAnyway={() => onFinished(finishOptions)}
        />
      )}
    </OnboardingFrame>
  );
}
