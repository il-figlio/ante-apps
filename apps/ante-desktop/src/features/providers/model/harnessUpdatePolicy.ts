import { storeItem } from "../../../shared/lib/storedChange";
import { invoke } from "@tauri-apps/api/core";
import type { HarnessId } from "../../sessions/model/session";

/** Internal key keeps the pre-rebrand prefix; see debt D-011. */
export const HARNESS_UPDATE_DECISIONS_KEY =
  "ante-desktop.harnessUpdateDecisions.v1";

const DAY_MS = 86_400_000;
/** "Remind me later" on an installable update. */
export const REMIND_LATER_MS = DAY_MS;

export type ReleaseInfo = {
  publishedAt?: string | null;
  cooldownDays?: number | null;
  policySource?: string | null;
};

export type CooldownStatus =
  | { state: "eligible" }
  | { state: "cooling"; daysLeft: number; eligibleAt: number };

/**
 * Machine-level "don't install releases younger than N days" policy. Missing
 * or unparseable data fails open: the notice then behaves as it always did.
 */
export function evaluateCooldown(
  info: ReleaseInfo | undefined,
  now: number = Date.now(),
): CooldownStatus {
  const days = info?.cooldownDays;
  if (!days || !(days > 0) || !info?.publishedAt) return { state: "eligible" };
  const published = Date.parse(info.publishedAt);
  if (Number.isNaN(published)) return { state: "eligible" };
  const eligibleAt = published + days * DAY_MS;
  if (eligibleAt <= now) return { state: "eligible" };
  return {
    state: "cooling",
    eligibleAt,
    daysLeft: Math.max(1, Math.ceil((eligibleAt - now) / DAY_MS)),
  };
}

export function cooldownLabel(daysLeft: number): string {
  return `Available in ${daysLeft} ${daysLeft === 1 ? "day" : "days"} · install delay policy`;
}

export function fetchReleaseInfo(
  harness: HarnessId,
  version: string,
): Promise<ReleaseInfo> {
  return invoke<ReleaseInfo>("harness_release_info", {
    provider: harness,
    version,
  });
}

/** `skip` is permanent for that exact version; `remindAt` is a deadline. */
type Decision = { skip: true } | { remindAt: number };
type Decisions = Record<string, Decision>;

const keyOf = (harness: HarnessId, version: string) => `${harness}@${version}`;

function load(): Decisions {
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(HARNESS_UPDATE_DECISIONS_KEY) ?? "{}",
    );
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Decisions)
      : {};
  } catch {
    return {};
  }
}

function save(decisions: Decisions) {
  try {
    storeItem(
      HARNESS_UPDATE_DECISIONS_KEY,
      JSON.stringify(decisions),
    );
  } catch {
    // Storage unavailable: the decision lasts for this run only.
  }
}

/**
 * Keyed by exact version, so a newer release is a different key and prompts
 * again with no cleanup needed.
 */
export function isUpdateSuppressed(
  harness: HarnessId,
  version: string,
  now: number = Date.now(),
): boolean {
  const decision = load()[keyOf(harness, version)];
  if (!decision) return false;
  if ("skip" in decision) return decision.skip === true;
  return typeof decision.remindAt === "number" && decision.remindAt > now;
}

export function skipUpdateVersion(harness: HarnessId, version: string) {
  save({ ...load(), [keyOf(harness, version)]: { skip: true } });
}

export function remindAboutUpdateAt(
  harness: HarnessId,
  version: string,
  remindAt: number,
) {
  const decisions = load();
  // A skip is stronger than a reminder.
  if ("skip" in (decisions[keyOf(harness, version)] ?? {})) return;
  save({ ...decisions, [keyOf(harness, version)]: { remindAt } });
}
