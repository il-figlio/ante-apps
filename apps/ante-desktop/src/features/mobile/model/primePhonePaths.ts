import { canonicalPaths, homeDir } from "../../../platform/tauri/fs";
import { pathsToPrime, recordCanonicalPaths, setPhoneHome } from "../../antes/model/phonePaths";

/**
 * Resolve the real paths the phone's project checks compare (project list, home,
 * and any extra such as the project a start names), so `cwdInsideProject` can
 * read them synchronously. Failures leave the cache as it was: unresolved paths
 * count as outside every project.
 */
export async function primePhonePaths(projectPaths: readonly string[], extra: readonly string[] = []): Promise<void> {
  try {
    setPhoneHome(await homeDir());
    recordCanonicalPaths(await canonicalPaths(pathsToPrime(projectPaths, extra)));
  } catch {
    /* fail closed: nothing new resolved */
  }
}
