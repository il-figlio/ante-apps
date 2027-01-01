import { router } from "expo-router";
import { Alert } from "react-native";

import { AiConsentError } from "./aiConsent";

/** Offers the setting when `reason` is a missing agreement; false for any other error. */
export function alertAiConsent(title: string, reason: unknown): boolean {
  if (!(reason instanceof AiConsentError)) return false;
  Alert.alert(title, reason.message, [
    { text: "Not now", style: "cancel" },
    { text: "Review", onPress: () => router.push("/settings/ai-sharing", { withAnchor: true }) },
  ]);
  return true;
}
