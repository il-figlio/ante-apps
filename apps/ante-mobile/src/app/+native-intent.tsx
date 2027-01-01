import { clearPairingRequest, isPairingUrl, requestPairing } from "@/features/connection/pairingRequest";
import { previousAnteRoute } from "@/features/connection/anteIdentity";

// Preserve the untouched query and fragment when adapting a previous app link.
const legacyPath = new RegExp(`^([a-z][a-z0-9+.-]*://|/)${previousAnteRoute}(-profile|-new)?(?=[/?#]|$)`, "i");

export function renameLegacyPath(path: string) {
  return path.replace(legacyPath, "$1ante$2");
}

/**
 * A pairing link that opens the app from outside (a Camera scan, Notes, a
 * message) is not a route: it is held for the phrase confirmation and the app
 * stays where it is. It never pairs by itself.
 */
export function redirectSystemPath({ path }: { path: string; initial?: boolean }) {
  try {
    if (isPairingUrl(path)) {
      requestPairing(path.trim().replace(/^\//, "ante-mobile://"), "deeplink");
      return "/";
    }
    return renameLegacyPath(path);
  } catch {
    clearPairingRequest();
    return "/";
  }
}
