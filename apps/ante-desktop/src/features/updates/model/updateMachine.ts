// The in-app update state machine (Tauri updater). No Tauri imports here: the plugin, the clock, the timers
// and the settings store are injected, so tests run it against a mocked plugin (updateMachine.test.ts) and
// the real bindings live in updatePlugin.ts.
//
// Rules this file enforces:
//   * a check is a quiet GET to the build's own feed; a failed automatic check never shows anything;
//   * nothing is installed without the owner's click (`install()`), or the optional "install on quit"
//     setting, which only arms a quit-time install of an update the owner has already seen offered;
//   * an update is offered only when the feed names this build's channel and flavor (phone builds keep
//     their own line), and the plugin verifies the signature on download (never disabled here).

export type UpdateChannel = "stable" | "owner";
export type UpdateFlavor = "plain" | "phone";

export type UpdatePhase =
  | "disabled" // this build has no usable feed (dev build, ad-hoc build, bad config)
  | "managed" // installed through apt/dnf: updates come from the package manager
  | "idle" // started, nothing checked yet
  | "checking"
  | "current"
  | "available"
  | "downloading"
  | "installing" // downloaded, replacing the app, about to relaunch
  | "error";

/** What the native side says about this build (src-tauri/src/updates.rs `updater_info`). */
export type UpdaterInfo = {
  channel: UpdateChannel | null;
  endpoint: string | null;
  flavor: UpdateFlavor;
  disabledReason: string | null;
  mainWindow: boolean;
};

export type DownloadProgress =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

/** The part of the plugin's `Update` this machine uses. */
export type UpdateHandle = {
  version: string;
  body?: string | null;
  date?: string | null;
  rawJson: Record<string, unknown>;
  downloadAndInstall(onEvent?: (event: DownloadProgress) => void): Promise<void>;
};

export type UpdatePlugin = {
  info(): Promise<UpdaterInfo>;
  currentVersion(): Promise<string>;
  isPackageManaged(): Promise<boolean>;
  /** The plugin's `check()`: resolves null when up to date. Signature verification happens on download. */
  check(): Promise<UpdateHandle | null>;
  /** Quits like every quit does, then starts again. False when the owner chose to keep the app running. */
  relaunch(): Promise<boolean>;
  /** Tells the native side whether a quit should install the waiting update. */
  armInstallOnQuit(armed: boolean, version: string | null): Promise<void>;
};

export type UpdateStore = {
  get(key: string): string | null;
  set(key: string, value: string): void;
};

export type Timers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

export type AvailableUpdate = { version: string; notes: string; date: string | null };

export type UpdateState = {
  phase: UpdatePhase;
  channel: UpdateChannel | null;
  currentVersion: string;
  /** Epoch ms of the last completed check (successful or "up to date"), or null. */
  lastChecked: number | null;
  /** Message of the last failed check or install, shown in Settings only. */
  lastError: string | null;
  autoCheck: boolean;
  installOnQuit: boolean;
  disabledReason: string | null;
  available: AvailableUpdate | null;
  /** 0-100 while downloading; null when the size is unknown. */
  progress: number | null;
  /** Already installed; only the relaunch is left. */
  installedVersion?: string | null;
  /** The banner was dismissed for this version in this session. */
  dismissedVersion: string | null;
};

export const KEYS = {
  autoCheck: "ante.updates.autoCheck",
  installOnQuit: "ante.updates.installOnQuit",
  lastChecked: "ante.updates.lastChecked",
} as const;

export const FIRST_CHECK_DELAY_MS = 15_000;
export const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

export type UpdateControllerOptions = {
  plugin: UpdatePlugin;
  store?: UpdateStore;
  now?: () => number;
  timers?: Timers;
  firstCheckDelayMs?: number;
  intervalMs?: number;
  /** Called once after an update was installed and before the app relaunches (the "What's new" card). */
  onInstalled?: (version: string) => void;
};

const defaultTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const memoryStore = (): UpdateStore => {
  const map = new Map<string, string>();
  return { get: (k) => map.get(k) ?? null, set: (k, v) => void map.set(k, v) };
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Pure: does the feed's answer belong to this build's channel and flavor? Mirrors updates.rs `feed_matches_build`. */
export function feedMatchesBuild(rawJson: Record<string, unknown> | undefined, channel: UpdateChannel, flavor: UpdateFlavor): boolean {
  return rawJson?.channel === channel && rawJson?.flavor === flavor;
}

/** Pure: the update's version is strictly newer than the running one (plain x.y.z[-pre] compare). */
export function isNewer(candidate: string, current: string): boolean {
  const parse = (v: string) => {
    const [core, pre] = v.replace(/^v/, "").split(/[-+]/, 2);
    return { n: core.split(".").map((x) => parseInt(x, 10) || 0), pre: v.includes("-") ? (pre ?? "") : null };
  };
  const a = parse(candidate);
  const b = parse(current);
  for (let i = 0; i < Math.max(a.n.length, b.n.length); i += 1) {
    const d = (a.n[i] ?? 0) - (b.n[i] ?? 0);
    if (d) return d > 0;
  }
  if (a.pre === b.pre) return false;
  if (a.pre === null) return true;
  if (b.pre === null) return false;
  return a.pre > b.pre;
}

export type UpdateController = ReturnType<typeof createUpdateController>;

export function createUpdateController(options: UpdateControllerOptions) {
  const { plugin, onInstalled } = options;
  const store = options.store ?? memoryStore();
  const now = options.now ?? Date.now;
  const timers = options.timers ?? defaultTimers;
  const firstDelay = options.firstCheckDelayMs ?? FIRST_CHECK_DELAY_MS;
  const interval = options.intervalMs ?? CHECK_INTERVAL_MS;

  const read = (key: string): string | null => {
    try {
      return store.get(key);
    } catch {
      return null;
    }
  };
  const write = (key: string, value: string) => {
    try {
      store.set(key, value);
    } catch {
      /* a per-viewer convenience: losing it only resets the setting */
    }
  };
  const storedLastChecked = Number(read(KEYS.lastChecked));

  let state: UpdateState = {
    phase: "idle",
    channel: null,
    currentVersion: "…",
    lastChecked: Number.isFinite(storedLastChecked) && storedLastChecked > 0 ? storedLastChecked : null,
    lastError: null,
    autoCheck: read(KEYS.autoCheck) !== "off",
    installOnQuit: read(KEYS.installOnQuit) === "on",
    disabledReason: null,
    available: null,
    progress: null,
    dismissedVersion: null,
  };
  let info: UpdaterInfo | null = null;
  let handle: UpdateHandle | null = null;
  let timer: unknown = null;
  let started = false;
  let scheduling = false;
  const listeners = new Set<() => void>();

  const set = (patch: Partial<UpdateState>) => {
    state = { ...state, ...patch };
    for (const l of [...listeners]) l();
  };

  const canCheck = () => info !== null && state.phase !== "disabled" && state.phase !== "managed";

  const syncArm = () => {
    const armed = state.installOnQuit && state.phase === "available" && handle !== null && handle.version !== state.installedVersion;
    // Only the exact version the owner was shown is armed; native installs nothing else on quit.
    void plugin.armInstallOnQuit(armed, armed && handle ? handle.version : null).catch(() => {});
  };

  const clearTimer = () => {
    if (timer !== null) timers.clear(timer);
    timer = null;
  };

  const schedule = (ms: number) => {
    clearTimer();
    if (!scheduling || !state.autoCheck || !canCheck()) return;
    timer = timers.set(() => {
      timer = null;
      void checkNow({ manual: false });
    }, ms);
  };

  async function checkNow({ manual }: { manual: boolean } = { manual: true }): Promise<UpdateState> {
    if (!canCheck() || state.phase === "checking" || state.phase === "downloading" || state.phase === "installing") return state;
    if (!manual && !state.autoCheck) return state;
    const before = state.phase;
    set({ phase: "checking", lastError: null, ...(manual ? { dismissedVersion: null } : {}) });
    try {
      const update = await plugin.check();
      const at = now();
      write(KEYS.lastChecked, String(at));
      if (!update) {
        handle = null;
        set({ phase: "current", lastChecked: at, available: null, progress: null });
      } else if (!info?.channel || !feedMatchesBuild(update.rawJson, info.channel, info.flavor)) {
        // A feed for another channel or flavor (a mis-uploaded latest.json): never offered.
        handle = null;
        set({ phase: "current", lastChecked: at, available: null, lastError: "The update feed is not for this build's channel, so it was ignored." });
      } else if (!isNewer(update.version, state.currentVersion)) {
        handle = null;
        set({ phase: "current", lastChecked: at, available: null });
      } else {
        handle = update;
        set({ phase: "available", lastChecked: at, available: { version: update.version, notes: (update.body ?? "").trim(), date: update.date ?? null } });
      }
    } catch (error) {
      // A quiet GET: an automatic check that fails shows nothing. Settings keeps the message.
      const stay: UpdatePhase = before === "available" && handle ? "available" : state.lastChecked ? "current" : "idle";
      set({ phase: manual ? "error" : stay, lastError: errorText(error) });
    }
    syncArm();
    schedule(interval);
    return state;
  }

  async function install(): Promise<UpdateState> {
    // The only path that installs. It is called from a click ("Install and relaunch") and nowhere else.
    if (!handle || (state.phase !== "available" && state.phase !== "error")) return state;
    const update = handle;
    // The offer is re-checked: whatever was shown must still be strictly newer than what is running.
    if (!isNewer(update.version, state.currentVersion)) {
      handle = null;
      set({ phase: "current", available: null, lastError: "That update is not newer than this version, so it was not installed." });
      syncArm();
      return state;
    }
    clearTimer();
    if (state.installedVersion === update.version) return relaunch();
    let downloaded = 0;
    let total = 0;
    set({ phase: "downloading", progress: 0, lastError: null });
    try {
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
          downloaded = 0;
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
        }
        set({ progress: total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null });
      });
      set({ phase: "installing", progress: 100, installedVersion: update.version });
      void plugin.armInstallOnQuit(false, null).catch(() => {});
      try {
        onInstalled?.(update.version);
      } catch {
        /* the notice is a nicety */
      }
    } catch (error) {
      // The plugin rejects a bad signature here; the owner sees why and the old version keeps running.
      set({ phase: "error", progress: null, lastError: errorText(error) });
      syncArm();
      schedule(interval);
      return state;
    }
    return relaunch();
  }

  /** The update is on disk. Staying in the running version is fine; the offer to relaunch stays. */
  async function relaunch(): Promise<UpdateState> {
    set({ phase: "installing", progress: 100, lastError: null });
    try {
      if (await plugin.relaunch()) return state;
      set({ phase: "available", progress: null });
    } catch (error) {
      set({ phase: "error", progress: null, lastError: errorText(error) });
    }
    syncArm();
    schedule(interval);
    return state;
  }

  return {
    getState: (): UpdateState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    /** Reads this build's info, then (main window, automatic checks on) schedules the first check after a short delay. */
    async start(): Promise<void> {
      if (started) return;
      started = true;
      try {
        const [version, i] = await Promise.all([plugin.currentVersion(), plugin.info()]);
        info = i;
        set({ currentVersion: version, channel: i.channel });
        if (await plugin.isPackageManaged().catch(() => false)) {
          set({ phase: "managed", disabledReason: "This install is updated through your package manager." });
          return;
        }
        if (i.disabledReason || !i.channel || !i.endpoint || !i.endpoint.startsWith("https://")) {
          set({ phase: "disabled", disabledReason: i.disabledReason ?? "This build has no update feed." });
          return;
        }
        scheduling = i.mainWindow;
        schedule(firstDelay);
      } catch (error) {
        set({ phase: "disabled", disabledReason: `Updates are unavailable: ${errorText(error)}` });
      }
    },

    stop(): void {
      clearTimer();
      scheduling = false;
      started = false;
    },

    /** "Check now" and the app menu item. Resolves with the state after the check. */
    checkNow: (opts?: { manual?: boolean }) => checkNow({ manual: opts?.manual ?? true }),
    install,

    setAutoCheck(on: boolean): void {
      write(KEYS.autoCheck, on ? "on" : "off");
      set({ autoCheck: on });
      if (on) schedule(interval);
      else clearTimer();
    },

    setInstallOnQuit(on: boolean): void {
      write(KEYS.installOnQuit, on ? "on" : "off");
      set({ installOnQuit: on });
      syncArm();
    },

    /** Hide the banner for this version until the next launch. The update stays available in Settings. */
    dismiss(): void {
      if (state.available) set({ dismissedVersion: state.available.version });
    },
  };
}
