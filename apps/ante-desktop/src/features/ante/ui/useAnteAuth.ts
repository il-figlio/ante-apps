import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  getAnteSnapshot,
  subscribeAnteSnapshot,
} from "../../../integrations/harness/providers/ante/anteSnapshot";
import { buildAccountsView } from "../connections/anteAccountsView";
import {
  ensureAnteSnapshot,
  getAnteAuthState,
  subscribeAnteAuth,
} from "../connections/anteAuthController";

/** Snapshot + derived accounts view + the shared sign-in run, for any surface. */
export function useAnteAuth() {
  const snapshot = useSyncExternalStore(
    subscribeAnteSnapshot,
    getAnteSnapshot,
    getAnteSnapshot,
  );
  const auth = useSyncExternalStore(
    subscribeAnteAuth,
    getAnteAuthState,
    getAnteAuthState,
  );
  useEffect(() => {
    ensureAnteSnapshot();
  }, []);
  const view = useMemo(
    () => buildAccountsView(snapshot.providers, snapshot.credentials),
    [snapshot.providers, snapshot.credentials],
  );
  return { snapshot, view, auth };
}
