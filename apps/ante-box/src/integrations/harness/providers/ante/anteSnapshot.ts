import type { AnteCatalogProvider, AnteCredential } from "./anteProtocol";

/**
 * The last `ante catalog` x `ante auth list` result, shared by the picker's
 * accounts section and Settings so both read one source and update together.
 */
export type AnteSnapshot = {
  providers: AnteCatalogProvider[];
  credentials: AnteCredential[];
  /** Set once a refresh has finished, with or without an error. */
  loaded: boolean;
  loading: boolean;
  error: string | null;
};

let snapshot: AnteSnapshot = {
  providers: [],
  credentials: [],
  loaded: false,
  loading: false,
  error: null,
};
const listeners = new Set<() => void>();

export const getAnteSnapshot = (): AnteSnapshot => snapshot;

export function subscribeAnteSnapshot(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function patchAnteSnapshot(patch: Partial<AnteSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const listener of [...listeners]) listener();
}
