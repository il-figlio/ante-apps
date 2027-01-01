import { useEffect, useState } from "react";
import {
  isHarnessAvailable,
  probeHarnessAvailability,
} from "../../../integrations/harness/core/availability";
import {
  inspectHarnessBinary,
  updateHarnessCli,
} from "../../../integrations/harness/core/child";
import {
  compareSemver,
  parseOpenCodeVersion,
} from "../../../integrations/harness/providers/opencode/opencodeProtocol";
import { refreshHarnessCatalogs } from "../../../integrations/harness/core/registry";
import { Check, Loader, X } from "../../../shared/ui/icons";
import { isPickerProviderVisible } from "../../sessions/model/models";
import {
  HARNESS_TITLE,
  HARNESSES,
  type HarnessId,
} from "../../sessions/model/session";
import { HarnessIcon } from "../../sessions/ui/HarnessIcon";
import {
  announceHarnessUpdated,
  fetchLatestHarnessVersion,
  findHarnessUpdates,
  onHarnessUpdated,
  UPDATABLE_HARNESSES,
  type HarnessUpdate,
} from "../model/harnessUpdates";
import {
  cooldownLabel,
  evaluateCooldown,
  fetchReleaseInfo,
  isUpdateSuppressed,
  REMIND_LATER_MS,
  remindAboutUpdateAt,
  skipUpdateVersion,
  type ReleaseInfo,
} from "../model/harnessUpdatePolicy";

type NoticeUpdate = HarnessUpdate & { release?: ReleaseInfo };

async function checkForHarnessUpdates(): Promise<NoticeUpdate[]> {
  await probeHarnessAvailability();
  const found = await findHarnessUpdates({
    harnesses: HARNESSES.filter(
      (id) =>
        UPDATABLE_HARNESSES.has(id) &&
        isHarnessAvailable(id) &&
        isPickerProviderVisible(id),
    ),
    installedVersion: async (id) => (await inspectHarnessBinary(id)).version,
    latestVersion: fetchLatestHarnessVersion,
  });
  const open = found.filter(
    (update) => !isUpdateSuppressed(update.harness, update.latest),
  );
  // Release dates only matter when the machine has an install delay; a failed
  // lookup leaves the row installable, as it was before the policy existed.
  return Promise.all(
    open.map(async (update): Promise<NoticeUpdate> => {
      const release = await fetchReleaseInfo(
        update.harness,
        update.latest,
      ).catch(() => undefined);
      return { ...update, release };
    }),
  );
}

type RowState =
  | { status: "idle" }
  | { status: "updating" }
  | { status: "updated"; version: string }
  | { status: "failed"; error: string };

/**
 * Some updaters exit cleanly without installing anything, so success is the
 * version the CLI reports afterwards, not the exit code. Its models are
 * reloaded before the row says so, so the picker is current by then.
 */
async function runUpdate(update: HarnessUpdate): Promise<RowState> {
  try {
    await updateHarnessCli(update.harness);
    const after = await inspectHarnessBinary(update.harness);
    const version = parseOpenCodeVersion(after.version ?? "");
    if (version && compareSemver(version, update.latest) >= 0) {
      await refreshHarnessCatalogs([update.harness], { force: true });
      void announceHarnessUpdated(update.harness).catch(() => undefined);
      return { status: "updated", version };
    }
    return {
      status: "failed",
      error: `Still on ${version ?? update.installed} after updating.`,
    };
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Explicit updates in another window can change this window's catalog. */
export function useHarnessCatalogUpdates() {
  // Mounted in every window, so the window that ran the update tells the
  // others to pick up the new CLI's models too.
  useEffect(() => {
    const unlisten = onHarnessUpdated((harness) => {
      void refreshHarnessCatalogs([harness], { force: true });
    }).catch(() => undefined);
    return () => {
      void unlisten.then((stop) => stop?.());
    };
  }, []);
}

/** Only mounted in Settings when optional tools are visible. Never probe on launch. */
export function HarnessUpdateNotice() {
  const [updates, setUpdates] = useState<NoticeUpdate[]>([]);
  const [rows, setRows] = useState<Partial<Record<HarnessId, RowState>>>({});
  const [status, setStatus] = useState<
    "idle" | "checking" | "empty" | "failed"
  >("idle");

  async function check() {
    setStatus("checking");
    setRows({});
    try {
      const next = await checkForHarnessUpdates();
      setUpdates(next);
      setStatus(next.length ? "idle" : "empty");
    } catch {
      setStatus("failed");
    }
  }

  if (!updates.length) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="rounded-md bg-content/5 px-2.5 py-1.5 text-xs text-content/80 hover:bg-content/10 disabled:opacity-50"
          disabled={status === "checking"}
          onClick={() => void check()}
        >
          {status === "checking" ? "Checking…" : "Check other CLI updates"}
        </button>
        <span role="status" className="text-xs text-content/60">
          {status === "failed"
            ? "Couldn’t check for updates."
            : status === "empty"
              ? "No updates found."
              : ""}
        </span>
      </div>
    );
  }

  const stateOf = (harness: HarnessId): RowState =>
    rows[harness] ?? { status: "idle" };
  const busy = updates.some(
    (update) => stateOf(update.harness).status === "updating",
  );
  const pending = updates.filter((update) => {
    const status = stateOf(update.harness).status;
    return (
      (status === "idle" || status === "failed") &&
      evaluateCooldown(update.release).state === "eligible"
    );
  });
  const anyUpdated = updates.some(
    (update) => stateOf(update.harness).status === "updated",
  );

  const start = (targets: HarnessUpdate[]) => {
    for (const update of targets) {
      setRows((current) => ({
        ...current,
        [update.harness]: { status: "updating" },
      }));
      void runUpdate(update).then((result) =>
        setRows((current) => ({ ...current, [update.harness]: result })),
      );
    }
  };
  const hideRow = (update: NoticeUpdate) => {
    setUpdates((current) =>
      current.filter((item) => item.harness !== update.harness),
    );
  };
  const skipVersion = (update: NoticeUpdate) => {
    skipUpdateVersion(update.harness, update.latest);
    hideRow(update);
  };
  const remindAt = (update: NoticeUpdate, at: number) => {
    remindAboutUpdateAt(update.harness, update.latest, at);
    hideRow(update);
  };
  return (
    <section
      aria-label="Harness updates"
      role="status"
      className="min-w-0 rounded-xl border border-content/10 text-content [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-stroke px-3 py-2">
        <span className="min-w-0 flex-[1_1_9rem] text-[12px] font-semibold">
          {updates.length === 1
            ? "CLI update available"
            : "CLI updates available"}
        </span>
        {pending.length > 1 ? (
          <button
            type="button"
            className="rounded-md px-2 py-1 text-[11px] font-medium text-content/70 hover:bg-content/10 hover:text-content"
            onClick={() => start(pending)}
          >
            Update all
          </button>
        ) : null}
        <button
          type="button"
          aria-label="Dismiss harness updates"
          disabled={busy}
          className="grid size-6 shrink-0 place-items-center rounded-md text-content/40 hover:bg-content/10 hover:text-content disabled:opacity-40 disabled:hover:bg-transparent"
          onClick={() => setUpdates([])}
        >
          <X className="size-3" strokeWidth={2} />
        </button>
      </div>
      <div className="divide-y divide-stroke">
        {updates.map((update) => (
          <HarnessUpdateRow
            key={update.harness}
            update={update}
            state={stateOf(update.harness)}
            onUpdate={() => start([update])}
            onSkip={() => skipVersion(update)}
            onRemind={(at) => remindAt(update, at)}
          />
        ))}
      </div>
      {anyUpdated ? (
        <p className="border-t border-stroke px-3 py-2 text-[11px] text-content/60">
          Model picker refreshed.
        </p>
      ) : null}
    </section>
  );
}

function HarnessUpdateRow({
  update,
  state,
  onUpdate,
  onSkip,
  onRemind,
}: {
  update: NoticeUpdate;
  state: RowState;
  onUpdate: () => void;
  onSkip: () => void;
  onRemind: (at: number) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const cooldown = evaluateCooldown(update.release);
  const cooling = cooldown.state === "cooling";
  const idle = state.status === "idle" || state.status === "failed";
  const linkButton =
    "rounded px-1 py-0.5 text-[11px] text-content/50 hover:bg-content/10 hover:text-content";
  return (
    <article className="px-3 py-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <HarnessIcon harness={update.harness} className="size-4 shrink-0" />
        <span className="min-w-0 flex-[1_1_8rem] text-[13px] font-medium">
          {HARNESS_TITLE[update.harness]}
        </span>
        {state.status === "updated" ? (
          <span className="flex shrink-0 items-center gap-1 text-[11px] text-emerald-400">
            <Check className="size-3.5" />
            Updated to {state.version}
          </span>
        ) : (
          <>
            <span className="min-w-0 font-mono text-[11px] text-content/50">
              {update.installed} → {update.latest}
            </span>
            <button
              type="button"
              disabled={state.status === "updating"}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-content/10 px-2 py-1 text-[11px] font-medium hover:bg-content/15 disabled:opacity-60 disabled:hover:bg-content/10"
              onClick={() => {
                if (cooling && state.status === "idle" && !confirming) {
                  setConfirming(true);
                  return;
                }
                setConfirming(false);
                onUpdate();
              }}
            >
              {state.status === "updating" ? (
                <>
                  <Loader className="size-3 animate-spin" />
                  Updating
                </>
              ) : state.status === "failed" ? (
                "Retry"
              ) : cooling ? (
                "Update anyway"
              ) : (
                "Update"
              )}
            </button>
          </>
        )}
      </div>
      {cooling && idle ? (
        <p className="mt-1.5 text-[11px] text-content/50">
          {cooldownLabel(cooldown.daysLeft)}
        </p>
      ) : null}
      {confirming && idle ? (
        <p role="alert" className="mt-1.5 text-[11px] text-amber-300/90">
          This release is inside your install delay. Press Update anyway again
          to install it now.
        </p>
      ) : null}
      {idle ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1 pl-6">
          <button type="button" className={linkButton} onClick={onSkip}>
            Skip this version
          </button>
          <button
            type="button"
            className={linkButton}
            onClick={() =>
              onRemind(
                cooldown.state === "cooling"
                  ? cooldown.eligibleAt
                  : Date.now() + REMIND_LATER_MS,
              )
            }
          >
            {cooling ? "Hide until eligible" : "Hide until tomorrow"}
          </button>
        </div>
      ) : null}
      {state.status === "failed" ? (
        <p
          role="alert"
          className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-red-300/90"
          title={state.error}
        >
          {state.error}
        </p>
      ) : null}
    </article>
  );
}
