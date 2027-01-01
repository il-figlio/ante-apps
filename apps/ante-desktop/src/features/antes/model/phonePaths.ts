/**
 * Real paths for the phone's project checks. `cwdInsideProject` compares real
 * paths on both sides (symlinks resolved); only the desktop's Rust side can
 * resolve them, so the mobile publish loop primes this cache (the paths in the
 * catalog, the home folder) and the checks read it synchronously. A path that
 * was never resolved reads as `undefined`, which counts as outside every
 * project (fails closed).
 */
let home: string | undefined;
const real = new Map<string, string | null>();

export function setPhoneHome(path: string | undefined): void {
  home = path || undefined;
}

/** Record what Rust resolved: a real path, or null when the path does not resolve. */
export function recordCanonicalPaths(resolved: Record<string, string | null | undefined>): void {
  for (const [path, canonical] of Object.entries(resolved)) real.set(path, canonical ?? null);
}

export function canonicalPhonePath(path: string): string | undefined {
  return real.get(path) ?? undefined;
}

export function clearPhonePaths(): void {
  real.clear();
  home = undefined;
}

/** The home folder and the real-path lookup every phone project check needs. */
export function phoneBaseContext(): { home: string | undefined; canonical: (path: string) => string | undefined } {
  return { home, canonical: canonicalPhonePath };
}

/** Paths to resolve for the checks: the project list, the home folder, and any extra (a start's project). */
export function pathsToPrime(projectPaths: readonly string[], extra: readonly string[] = []): string[] {
  return [...new Set([...projectPaths, ...extra, ...(home ? [home] : [])])].filter(Boolean);
}
