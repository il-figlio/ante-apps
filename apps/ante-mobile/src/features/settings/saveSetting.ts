import { Alert } from "react-native";

/**
 * Saves a setting before anything shows it, as `setAppLockEnabled` does: a
 * failed save changes nothing and says so. Returns whether `write` finished.
 * `write` writes synchronously, so a later change can't be overtaken by it.
 */
export function saveSetting(write: () => void): boolean {
  try {
    write();
    return true;
  } catch {
    Alert.alert("Setting not saved", "Ante couldn’t save the change on this phone, so nothing changed. Try again.");
    return false;
  }
}
