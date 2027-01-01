import Constants from "expo-constants";

/**
 * What this phone tells the desktop about itself, and what it says when the two do not fit.
 * The phone has no over-the-air updates: the app version, the native build number and the
 * embedded JS bundle are fixed at install, so they identify exactly what is running.
 * Every field is optional on the wire; an older desktop ignores the whole object.
 */
export const PROTOCOL = 1;
/** What this build supports; the desktop uses it to say which feature needs an update. */
export const FEATURES = ["stage", "ack", "clientInfo", "toolApprovals", "bootId", "watchSeq", "continueFromSaved"] as const;
/** What this build needs the desktop to have to do any work. Nothing today: it works with older desktops. */
export const REQUIRES: readonly string[] = [];

export const UPDATE_PHONE = "Update Ante on the phone";
export const UPDATE_DESKTOP = "Update Ante Desktop on the Mac";

export type ClientInfo = {
  app?: string;
  build?: string;
  js?: string;
  protocol: number;
  features: readonly string[];
  requires: readonly string[];
};

/** The release's JS bundle identity, set when the app is built (EXPO_PUBLIC_JS_BUNDLE_ID); "embedded" otherwise. */
export function jsBundleIdentity(): string {
  return (process.env.EXPO_PUBLIC_JS_BUNDLE_ID ?? "").trim() || "embedded";
}

const token = (value: unknown, max: number) =>
  typeof value === "string" && value.length > 0 && value.length <= max && /^[\x21-\x7e]+$/.test(value) ? value : undefined;

export function clientInfo(): ClientInfo {
  const config = Constants.expoConfig;
  const build = config?.ios?.buildNumber ?? (config?.android?.versionCode != null ? String(config.android.versionCode) : undefined);
  return {
    app: token(config?.version, 32),
    build: token(build, 32),
    js: token(jsBundleIdentity(), 64),
    protocol: PROTOCOL,
    features: FEATURES,
    requires: REQUIRES,
  };
}

/**
 * Whether the desktop's `compat` report fits this build, as the sentence naming which side
 * needs an update; null when it fits or the desktop sends none (an older desktop is fine).
 */
export function compatNotice(catalog: { compat?: { protocol?: unknown; features?: unknown } } | null | undefined): string | null {
  const compat = catalog?.compat;
  if (!compat) return null;
  const protocol = typeof compat.protocol === "number" ? compat.protocol : undefined;
  if (protocol !== undefined && protocol > PROTOCOL) return UPDATE_PHONE;
  if (protocol !== undefined && protocol < PROTOCOL) return UPDATE_DESKTOP;
  const features = Array.isArray(compat.features) ? compat.features : [];
  const missing = REQUIRES.find((name) => !features.includes(name));
  return missing ? `${UPDATE_DESKTOP}: it needs "${missing}"` : null;
}

export { approvalWhere, desktopApprovalNote, type ApprovalWhere } from "@/features/workspace/approvalWhere";
