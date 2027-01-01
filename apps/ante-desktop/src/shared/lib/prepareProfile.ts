import { upgradeProfileKeys } from "./desktopUpgrade";

// Entry points import this first. Workspace modules snapshot preferences as they load.
try {
  upgradeProfileKeys(localStorage);
} catch {
  console.warn("Unable to migrate desktop preferences. Will retry on next launch.");
}
