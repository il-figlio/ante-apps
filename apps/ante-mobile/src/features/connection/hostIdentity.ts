// Pure, so tests and the transcript loop can use it without the app's native modules.
// docs/ante/HOST_EXECUTION_CONTRACT.md (desktop repo) is the contract this follows.
import { displayHostName } from "./invitation";

/** Who runs this phone's work, from `workspace.list` `host`; absent from an older desktop. */
export type HostReport = { bootId?: string; name?: string; owner?: "window" | "hidden" | "none" };

/**
 * Three different things, never confused in copy or in state:
 *  - `reconnected`: the phone lost and regained the same desktop process (same boot ID). That does
 *    not prove its window or a turn's runtime was never interrupted: the copy points to the stage.
 *  - `restarted`: Ante Desktop itself restarted (a new boot ID). A turn that was running did not continue.
 *  - provider-session resume: a provider could not pick up its old session; that is a session
 *    error with its own offer (sessionError.ts), not a host event.
 */
export type HostEvent = "reconnected" | "restarted";

export const HOST_COPY: Record<HostEvent, string> = {
  reconnected: "Reconnected. Check the conversation for the latest status.",
  restarted:
    "The host restarted. Check the conversation before sending again. Work may have stopped.",
};

/** What changed between two `workspace.list` replies. `wasOffline`: the phone had lost contact in between. */
export function hostTransition(
  previousBoot: string | undefined,
  nextBoot: string | undefined,
  wasOffline: boolean,
): HostEvent | null {
  if (previousBoot && nextBoot && previousBoot !== nextBoot) return "restarted";
  return wasOffline ? "reconnected" : null;
}

/** The host line under a session's title: where it runs, on which account and model. */
export function executionLine(input: {
  host?: HostReport;
  pairedName?: string;
  accountLabel?: string;
  modelName?: string;
}): string {
  const name = displayHostName(input.host?.name || input.pairedName || "");
  const where = name
    ? input.host?.owner === "hidden" && name !== "Ante Box"
      ? `On ${name} (no window open)`
      : `On ${name}`
    : undefined;
  return [where, input.accountLabel, input.modelName].filter(Boolean).join(" · ");
}

/** A watch frame's host stamp; absent from an older desktop. */
export type FrameStamp = { bootId?: string; seq?: number; snapshot?: boolean };

/**
 * Ordering for one watch subscription. `accept` takes a batch of frames and says whether the
 * stream is still whole: false on a sequence gap, or on frames from a different desktop process
 * than the one subscribed to. The caller then drops the stream and subscribes again, which
 * brings a new authoritative snapshot. Frames with no stamp (an older desktop) are accepted.
 */
export function createWatchStream() {
  let bootId: string | undefined;
  let seq = 0;
  return {
    accept(frames: readonly { host?: FrameStamp }[]): boolean {
      for (const frame of frames) {
        const stamp = frame.host;
        if (!stamp || typeof stamp.seq !== "number") continue;
        if (bootId && stamp.bootId && stamp.bootId !== bootId) return false;
        if (stamp.seq !== seq + 1) return false;
        bootId = stamp.bootId ?? bootId;
        seq = stamp.seq;
      }
      return true;
    },
    get seq() {
      return seq;
    },
  };
}
