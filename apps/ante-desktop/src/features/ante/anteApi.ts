/**
 * The single seam between the Ante UI and the harness/Tauri layers: T1's
 * anteCli.ts for credentials, binary and picker refresh; T2's Tauri commands
 * for the credential pool; the app's child spawning for sign-in.
 */
import { invoke } from "@tauri-apps/api/core";
import {
  acquireHarnessBridge,
  killChild,
  resolveAnteBinary,
  spawnChild,
  unwatchChild,
  watchChild,
  writeChild,
} from "../../integrations/harness/core/child";
import {
  listAnteCredentials,
  loadAnteCatalog,
  refreshAnteModels,
} from "../../integrations/harness/providers/ante/anteCli";
import type { AnteChildIo } from "./connections/anteLogin";
import type { RawAnteCredential } from "./connections/anteAccounts";

export {
  listAnteCredentials,
  loadAnteCatalog,
  refreshAnteModels,
  resolveAnteBinary,
};

export function anteCredentialPoolGet(
  provider: string,
): Promise<{ references: string[] | null }> {
  return invoke("ante_credential_pool_get", { provider });
}

export function anteCredentialPoolSet(
  provider: string,
  references: string[],
): Promise<{ backupPath: string }> {
  return invoke("ante_credential_pool_set", { provider, references });
}

/** The top-level `provider` and `model` in Ante's settings.json; null when unset. */
export function anteDefaultModelGet(): Promise<{
  provider: string | null;
  model: string | null;
}> {
  return invoke("ante_default_model_get");
}

/** Both or neither: null clears Ante's default so it picks its own. */
export function anteDefaultModelSet(
  choice: { provider: string; model: string } | null,
): Promise<void> {
  return invoke("ante_default_model_set", {
    provider: choice?.provider ?? null,
    model: choice?.model ?? null,
  });
}

/** Real process I/O over the app's child spawning. */
export const anteChildIo: AnteChildIo = (() => {
  const releases = new Map<string, () => void>();
  return {
    async spawn(id, command, args, cwd) {
      releases.set(id, await acquireHarnessBridge());
      try {
        await spawnChild(id, command, args, cwd, undefined, "ante");
      } catch (error) {
        releases.get(id)?.();
        releases.delete(id);
        throw error;
      }
    },
    watch: (id, onLine, onExit, onStderr) =>
      watchChild(id, onLine, onExit, onStderr),
    unwatch(id) {
      unwatchChild(id);
      releases.get(id)?.();
      releases.delete(id);
    },
    // harness_write appends the newline itself.
    write: (id, text) => writeChild(id, text.replace(/\n$/, "")),
    kill: (id) => killChild(id),
  };
})();

/** After sign-in, sign-out or a pool change. */
export async function refreshAfterAuthChange(): Promise<RawAnteCredential[]> {
  const credentials = await listAnteCredentials();
  await refreshAnteModels().catch(() => undefined);
  return credentials;
}
