import React, { useLayoutEffect } from "react";
import ReactDOM from "react-dom/client";
// TEMPORARY: remove with src/debugAnteScroll.ts.
if (import.meta.env.DEV) void import("./debugAnteScroll").catch(console.warn);
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  activateWindowAppearance,
  initAppearance,
} from "./features/settings/model/appearance";
import { initSounds } from "./features/settings/model/sounds";
import {
  abortQuit,
  askQuitConfirmation,
  commitQuit,
  lookOnceMore,
  loadBootWorkspace,
  reportQuitPoll,
  type LastLook,
  type QuitQuestion,
} from "./app/model/appLifecycle";
import { homeDir } from "./platform/tauri/fs";
import { loadOriginMigrationCutoff } from "./features/sessions/model/originMigration";
import { setHomeDir } from "./shared/lib/paths";
import { installNativeContextMenuGuard } from "./shared/lib/nativeContextMenu";
import { consumeInstalledUpdate } from "./app/model/updateNotice";
import { initializeProviderBinaryPaths } from "./features/providers/model/providerBinaryPaths";
import { ErrorBoundary } from "./shared/ui/ErrorBoundary";
import { logBootUiReady, startAppLog } from "./integrations/harness/core/appLog";
import { OnboardingGate } from "./features/onboarding/ui/OnboardingGate";
import { loadOnboardingState } from "./features/onboarding/model/onboardingApi";
import { listAntes } from "./features/antes/model/ante";
import { loadAnteIdentity } from "./features/antes/model/anteIdentity";
// Lets file commands reach a connected machine for `remote://` paths.
import "./features/connections/model/remoteCommands";
import "./styles/index.css";

performance.mark("ante-desktop:bootstrap");
// The native watchdog pings during setup, before the workspace mounts.
const stopAppLog = startAppLog();
if (import.meta.hot) import.meta.hot.dispose(stopAppLog);

// Let local boot IPC overlap loading/evaluating the workspace UI.
const appLoaded = import("./app/App");

// One-time upgrade migration: Rust stamped the cutoff at launch (before any phone can pair);
// read it before any session loads. No cutoff (an error, browser dev) tags nothing: fail closed.
const originCutoffLoaded = loadOriginMigrationCutoff();
initAppearance();
initSounds();
installNativeContextMenuGuard();
// Prime the real home directory before the first render so every `~/` file
// reference resolves consistently. The IPC call is local and failures remain
// best-effort, falling back to inference from a session's cwd.
const homeDirPrimed = homeDir()
  .then(setHomeDir)
  .catch(() => {});
const providerBinaryPathsPrimed = initializeProviderBinaryPaths().catch(
  () => undefined,
);

// Every Ante's saved look before the first render, so the rail draws each Ante
// and its look-based name once, not a default that changes as the look loads.
// The read is side-effect free and local; a failure draws the defaults.
const anteLooksPrimed = Promise.all(listAntes().map((ante) => loadAnteIdentity(ante.id))).catch(
  () => undefined,
);

// First-run state; null (backend without onboarding, browser dev) shows the app.
const onboardingPrimed = loadOnboardingState().catch(() => null);

function dismissBootSplash() {
  const splash = document.getElementById("boot-splash");
  if (!splash || splash.dataset.dismissed === "1") return;
  splash.dataset.dismissed = "1";
  const fade = () => {
    activateWindowAppearance();
    splash.classList.add("boot-splash-out");
    window.setTimeout(() => {
      splash.remove();
      performance.mark("ante-desktop:ui-ready");
      performance.measure("ante-desktop:navigation-to-ui", {
        start: 0,
        end: "ante-desktop:ui-ready",
      });
    }, 180);
  };
  // useLayoutEffect runs before paint. Two frames later the app is on
  // screen, so the fade reveals UI instead of the desktop blur.
  requestAnimationFrame(() => {
    requestAnimationFrame(fade);
  });
}

function BootGate({ children, onMounted }: { children: React.ReactNode; onMounted: () => void }) {
  useLayoutEffect(() => {
    dismissBootSplash();
    onMounted();
  }, [onMounted]);
  return children;
}

void listen<number>("quit_poll", (event) => {
  void reportQuitPoll(event.payload);
});
// Scoped to this window on purpose: a global `listen` is registered as `Any`,
// which Tauri matches for every event regardless of the emitter's target, so
// one dialog would become one per window.
void getCurrentWebviewWindow().listen<QuitQuestion>("quit_confirm", (event) => {
  void askQuitConfirmation(event.payload);
});
void listen<number>("quit_commit", (event) => {
  void commitQuit(event.payload);
});
void listen<LastLook>("quit_last_look", (event) => {
  void lookOnceMore(event.payload, getCurrentWebviewWindow().label);
});
void listen("quit_aborted", () => {
  abortQuit();
});

const bootStarted = performance.now();
let workspaceMs = 0;
// The cutoff first: sessions are tagged against it as they load.
const bootWorkspace = originCutoffLoaded.then(() => loadBootWorkspace()).finally(() => {
  workspaceMs = performance.now() - bootStarted;
});

// Bootstrap owns the deadline and the fallback, including module-load failures.
export async function mount(signal: AbortSignal, onMounted: () => void) {
  const [
    ,
    ,
    onboarding,
    ,
    { windowTransfer, resumed, fresh, history, historyCwd },
    { default: App },
  ] = await Promise.all([
    homeDirPrimed,
    providerBinaryPathsPrimed,
    onboardingPrimed,
    anteLooksPrimed,
    bootWorkspace,
    appLoaded,
  ]);
  // A late IPC response must not replace the timeout screen.
  if (signal.aborted) return;
  performance.mark("ante-desktop:workspace-ready");
  logBootUiReady(workspaceMs);
  const installedUpdate = windowTransfer ? null : consumeInstalledUpdate();
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      {/* BootGate sits outside the boundary so the splash is dismissed even
          when the tree below throws on first render and the fallback shows. */}
      <BootGate onMounted={onMounted}>
        <ErrorBoundary view="root" label="Ante">
          <OnboardingGate initial={windowTransfer ? null : onboarding}>
            <App
              windowTransfer={windowTransfer}
              resumed={resumed}
              fresh={fresh}
              installedUpdate={installedUpdate}
              history={history}
              historyCwd={historyCwd}
            />
          </OnboardingGate>
        </ErrorBoundary>
      </BootGate>
    </React.StrictMode>,
  );
}
