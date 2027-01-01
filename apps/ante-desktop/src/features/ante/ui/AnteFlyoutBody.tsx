import type { ReactNode } from "react";
import { AnteAccountsPanel, AnteFirstRun } from "./AnteAccountsPanel";
import { expiredRows } from "../connections/anteAccountsView";
import { useAnteAuth } from "./useAnteAuth";

/** Sign-in commands run from the home directory, not a project. */
const AUTH_CWD = "~";

/**
 * The Ante tab offers sign-in or assignment until a provider has models to
 * show. Other tabs pass straight through.
 */
export function AnteFlyoutBody({
  enabled,
  defaultOnly,
  onNavigate,
  children,
}: {
  enabled: boolean;
  defaultOnly?: boolean;
  onNavigate: () => void;
  children: ReactNode;
}) {
  if (!enabled) return <>{children}</>;
  return <AnteTabBody defaultOnly={defaultOnly} onNavigate={onNavigate}>{children}</AnteTabBody>;
}

function AnteTabBody({
  defaultOnly,
  onNavigate,
  children,
}: {
  defaultOnly?: boolean;
  onNavigate: () => void;
  children: ReactNode;
}) {
  const { snapshot, view } = useAnteAuth();
  if (snapshot.loaded && !snapshot.error && !view.hasUsableRoute) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-none p-1">
        {/* A local CLI default can work without credentials. Keep only that
            option visible here, never stale rows from a previous account. */}
        {defaultOnly ? children : null}
        {view.hasValidCredential ? (
          <>
            <p className="px-3 py-2 text-[12px] text-content/70">
              Check the provider assignment or refresh your accounts.
            </p>
            <AnteAccountsPanel cwd={AUTH_CWD} defaultOpen onNavigate={onNavigate} />
          </>
        ) : (
          <AnteFirstRun cwd={AUTH_CWD} onNavigate={onNavigate} />
        )}
      </div>
    );
  }
  const attention = !!snapshot.error || (snapshot.loaded && expiredRows(view).length > 0);
  return (
    <>
      {children}
      <AnteAccountsPanel
        cwd={AUTH_CWD}
        withModels
        defaultOpen={attention}
        onNavigate={onNavigate}
      />
    </>
  );
}
