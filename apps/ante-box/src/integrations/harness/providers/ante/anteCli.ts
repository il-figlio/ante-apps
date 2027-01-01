import {
  setHarnessModels,
  type AgentModel,
} from "../../../../features/sessions/model/models";
import { execChild, resolveAnteBinary } from "../../core/child";
import {
  buildAnteModels,
  parseAnteCatalog,
  parseAnteCredentials,
  setAnteCredentialReferences,
  type AnteCatalogProvider,
  type AnteCredential,
} from "./anteProtocol";
import { patchAnteSnapshot } from "./anteSnapshot";

export type { AnteCatalogProvider, AnteCredential } from "./anteProtocol";
export { resolveAnteBinary } from "../../core/child";

/** `ante auth list --json`: credential references and states, never secrets. */
export async function listAnteCredentials(): Promise<AnteCredential[]> {
  const { path } = await resolveAnteBinary();
  const stdout = await execChild(
    path,
    ["auth", "list", "--json"],
    undefined,
    "ante",
  );
  const credentials = parseAnteCredentials(stdout);
  setAnteCredentialReferences(credentials);
  return credentials;
}

/** `ante catalog`: providers with their preferred models. */
export async function loadAnteCatalog(): Promise<AnteCatalogProvider[]> {
  const { path } = await resolveAnteBinary();
  const stdout = await execChild(path, ["catalog"], undefined, "ante");
  return parseAnteCatalog(stdout);
}

/** The picker list for a headless host (no overlay side effects). */
export async function discoverAnteModels(): Promise<AgentModel[]> {
  const [providers, credentials] = await Promise.all([
    loadAnteCatalog(),
    listAnteCredentials(),
  ]);
  return buildAnteModels(providers, credentials);
}

let inflight: Promise<void> | null = null;

/**
 * Rebuild the picker from `ante catalog` x `ante auth list`. Call after a
 * sign-in, sign-out or pool change. Failures keep the previous list.
 */
export function refreshAnteModels(): Promise<void> {
  if (inflight) return inflight;
  patchAnteSnapshot({ loading: true });
  inflight = Promise.all([loadAnteCatalog(), listAnteCredentials()])
    .then(([providers, credentials]) => {
      setHarnessModels("ante", buildAnteModels(providers, credentials));
      patchAnteSnapshot({
        providers,
        credentials,
        loaded: true,
        loading: false,
        error: null,
      });
    })
    .catch((error: unknown) => {
      console.debug("[ante-desktop] ante catalog", error);
      patchAnteSnapshot({
        loaded: true,
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
