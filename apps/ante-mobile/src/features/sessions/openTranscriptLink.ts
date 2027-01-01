import { Alert, Linking } from "react-native";

/** The links a transcript may open outside the app: web pages and mail. */
const EXTERNAL = /^(https?:\/\/|mailto:)/i;

export const isExternalLink = (url: string) => EXTERNAL.test(url.trim());

/**
 * Opens a link from transcript content, which an agent or a web page it read
 * may have written. Only `http(s)` and `mailto` go out, and only after the
 * person has seen the full address in a confirmation (plan section 4: a link's
 * label can say anything). Anything else, including pairing links, is
 * ignored. `ante-file:` links are the transcript's own and never come here.
 * Returns whether a confirmation was shown.
 */
export function openTranscriptLink(url: string): boolean {
  const target = url.trim();
  if (!isExternalLink(target)) return false;
  Alert.alert(
    "Open this link?",
    target,
    [
      { text: "Cancel", style: "cancel" },
      { text: "Open", onPress: () => void Linking.openURL(target).catch(() => {}) },
    ],
    { cancelable: true },
  );
  return true;
}
