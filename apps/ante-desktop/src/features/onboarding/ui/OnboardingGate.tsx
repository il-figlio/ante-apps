import { useCallback, useEffect, useState, type ReactNode } from "react";
import { openAnteAccountsSettings } from "../../ante/anteEvents";
import { BootSplash } from "./BootSplash";
import { OnboardingFlow, WaitingForSetup, type FinishOptions } from "./OnboardingFlow";
import {
  claimOnboarding,
  completeOnboarding,
  currentWindowLabel,
  hasClaimedOnboarding,
  loadOnboardingState,
  OWNER_WINDOW_LABEL,
  type OnboardingState,
} from "../model/onboardingApi";
import { routeFor, WAIT_POLL_MS } from "../model/onboardingFlow";

type Phase = "splash" | "onboarding" | "wait" | "app";

/** The shell needs a moment to mount its listeners before it can be asked to open Settings. */
const OPEN_ACCOUNTS_DELAY_MS = 800;

/**
 * Renders the primary window's splash and first-run onboarding. The shell
 * is not mounted until they finish, so it starts against the engine that
 * onboarding chose. `initial` is the state loaded before first render; null
 * (backend unreachable, window transfer) goes straight to the app.
 *
 * Exactly one window runs onboarding: the first window (or one that took it
 * over, or was reloaded after "Run onboarding again"). Any other window
 * waits on a plain screen and opens the app once the state is complete.
 * `windowLabel` is injectable for tests.
 */
export function OnboardingGate({
  initial,
  children,
  windowLabel,
}: {
  initial: OnboardingState | null;
  children: ReactNode;
  windowLabel?: string;
}) {
  const primary = (windowLabel ?? currentWindowLabel()) === OWNER_WINDOW_LABEL;
  const [owner, setOwner] = useState(() => primary || hasClaimedOnboarding());
  const route = routeFor(initial, { owner });
  const [phase, setPhase] = useState<Phase>(() => {
    if (primary && initial) return "splash";
    if (route === "wait-for-onboarding") return "wait";
    return route === "splash-then-onboarding" ? "onboarding" : "app";
  });

  const afterSplash = useCallback(() => {
    if (route === "splash-then-existing") {
      // Existing installs are recorded silently and never see onboarding.
      void completeOnboarding("existing").catch(() => {});
    }
    setPhase(route === "splash-then-onboarding" ? "onboarding" : "app");
  }, [route]);

  const finished = useCallback((opts?: FinishOptions) => {
    setPhase("app");
    if (opts?.openAccounts) {
      window.setTimeout(() => openAnteAccountsSettings(opts.providerId), OPEN_ACCOUNTS_DELAY_MS);
    }
  }, []);

  // A waiting window opens the app as soon as the first window records
  // completion. A failed read keeps waiting; "Set up here" is always offered.
  useEffect(() => {
    if (phase !== "wait") return;
    let live = true;
    const id = window.setInterval(() => {
      void loadOnboardingState()
        .then((s) => {
          if (live && !s.firstRun) setPhase("app");
        })
        .catch(() => {});
    }, WAIT_POLL_MS);
    return () => {
      live = false;
      window.clearInterval(id);
    };
  }, [phase]);

  if (phase === "app" || !initial) return <>{children}</>;
  if (phase === "wait") {
    return (
      <WaitingForSetup
        onTakeOver={() => {
          claimOnboarding();
          setOwner(true);
          setPhase("onboarding");
        }}
      />
    );
  }
  if (phase === "splash") return <BootSplash onDone={afterSplash} />;
  return <OnboardingFlow state={initial} onFinished={finished} />;
}
