import { invoke } from "@tauri-apps/api/core";
import type { Block, Session } from "./session";

/**
 * One-time upgrade migration for turn origin (round 4; the cutoff moved to Rust in round 5). Origin
 * fails closed: an untagged user block reads as phone. Sessions written before origin existed
 * have only untagged blocks, so the first launch of this version stamps a
 * cutoff (before any phone can pair; in Rust app data, once), and a user block with no origin that is
 * older than the cutoff (by its own time, or its session's last update) is the owner's: it is tagged "desktop". Anything
 * untagged after the cutoff stays untagged (phone), so the migration never
 * widens a block a new code path left untagged.
 */
let cutoff = 0;

/**
 * Reads the cutoff the desktop's Rust side stamped once, at the first launch of this version
 * (src-tauri/src/origin_cutoff.rs: signed, kept in app data, never in WebView storage, so
 * clearing site data cannot move it). Call once at boot, before any session loads. An error,
 * a missing stamp or one that fails its signature is 0: nothing untagged is promoted to the
 * owner's (it reads as phone, which fails closed).
 */
export async function loadOriginMigrationCutoff(
  read: () => Promise<number> = () => invoke<number>("origin_migration_cutoff"),
): Promise<number> {
  try {
    const value = Number(await read());
    cutoff = Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    cutoff = 0;
  }
  return cutoff;
}

/** The cutoff loaded at boot; 0 until then (and when there is none), which tags nothing. */
export function originMigrationCutoff(): number {
  return cutoff;
}

/** Test hook. */
export function setOriginMigrationCutoffForTest(value: number): void {
  cutoff = value;
}

/** When a block was written, as far as the record says; unknown stays unknown (and untagged). */
const timeOf = (block: Block, fallback: number | undefined) => block.sentAt ?? block.startedAt ?? fallback;

/** Tags the legacy (untagged, older than the cutoff) user blocks of a loaded session as the desktop's. */
export function tagLegacyUserBlocks<T extends Pick<Session, "blocks"> & { updatedAt?: number }>(
  session: T,
  cutoff: number,
): T {
  let changed = false;
  const blocks = session.blocks.map((block) => {
    if (block.role !== "user" || block.origin || block.internal) return block;
    const when = timeOf(block, session.updatedAt);
    // No known time: not provably older than the cutoff, so it stays untagged (phone).
    if (when === undefined || when >= cutoff) return block;
    changed = true;
    return { ...block, origin: "desktop" as const };
  });
  return changed ? { ...session, blocks } : session;
}
