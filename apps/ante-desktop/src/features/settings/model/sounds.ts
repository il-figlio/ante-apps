import { storeItem } from "../../../shared/lib/storedChange";
import { play, setEnabled, setVolume, type SoundName } from "cuelume";
import type { LinkedWorkItemUpdateCard } from "../../inbox/model/linkedWorkItemActivity";
import {
  allowsProjectNotification,
  type NotificationSubject,
} from "../../notifications/model/notificationPreferences";
import { inboxNotificationProject } from "../../notifications/model/notificationProjects";

const KEY = "ante-desktop.sounds";
const ENABLED_AT_KEY = "ante-desktop.soundsEnabledAt";

export const SOUNDS_DEFAULT = true;

/** Soft enough to sit in the background while a turn runs in another app. */
export const SOUNDS_VOLUME = 0.55;

export const SOUNDS_CHANGE_EVENT = "ante-desktop:sounds-change";

export type SoundCue =
  | "turnFinished"
  | "inputRequested"
  | "inboxUnseen"
  | "linkedActivity"
  | "updateAvailable"
  | "mascot"
  | "switch"
  | "copy";

const CUES: Record<SoundCue, SoundName> = {
  turnFinished: "success",
  inputRequested: "arrival",
  inboxUnseen: "bloom",
  linkedActivity: "chime",
  updateAvailable: "arrival",
  mascot: "droplet",
  switch: "toggle",
  copy: "scan",
};

export function loadSoundsEnabled(): boolean {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw == null) return SOUNDS_DEFAULT;
    return raw === "1" || raw === "true";
  } catch {
    return SOUNDS_DEFAULT;
  }
}

export function saveSoundsEnabled(value: boolean) {
  const resuming = value && !loadSoundsEnabled();
  try {
    storeItem(KEY, value ? "1" : "0");
    if (resuming) storeItem(ENABLED_AT_KEY, String(Date.now()));
  } catch {
    // private mode / quota
  }
  applySoundEngine();
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<boolean>(SOUNDS_CHANGE_EVENT, { detail: value }),
  );
}

function applySoundEngine() {
  setEnabled(loadSoundsEnabled());
  setVolume(SOUNDS_VOLUME);
}

/** Apply the stored mute/volume before the first cue. */
export function initSounds() {
  applySoundEngine();
}

type ProjectSoundCue =
  | "turnFinished"
  | "inputRequested"
  | "inboxUnseen"
  | "linkedActivity";

/** Project cues require their subject so new sources cannot bypass project policy. */
export function playCue(cue: Exclude<SoundCue, ProjectSoundCue>): boolean;
export function playCue(
  cue: ProjectSoundCue,
  subject: NotificationSubject,
): boolean;
export function playCue(cue: SoundCue, subject?: NotificationSubject): boolean {
  if (!loadSoundsEnabled()) return false;
  if (subject && !allowsProjectNotification(subject)) return false;
  if (subject?.occurredAt !== undefined) {
    try {
      if (subject.occurredAt < Number(localStorage.getItem(ENABLED_AT_KEY)))
        return false;
    } catch {
      /* Audio can still play when storage is unavailable. */
    }
  }
  applySoundEngine();
  const trigger = () => cue === "mascot" ? play(CUES[cue], { volume: 0.18 }) : play(CUES[cue]);
  if (audioContext) trigger();
  else captureAudioContext(trigger);
  scheduleSuspend();
  return true;
}

/** Past the longest cue's tail (arrival, ~1.75 s), with room to spare. */
export const SOUNDS_SUSPEND_MS = 4_000;

let audioContext: AudioContext | undefined;
let suspendTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * cuelume creates its shared AudioContext inside the first `play` and never
 * suspends it, so a running context holds a CoreAudio stream open for the
 * life of the app (a steady ~6% in coreaudiod). Swap the constructor for that
 * one call to keep a handle; cuelume resumes a suspended context on its own.
 */
function captureAudioContext(run: () => void) {
  const Native =
    typeof window === "undefined" ? undefined : window.AudioContext;
  if (!Native) return run();
  window.AudioContext = class extends Native {
    constructor(options?: AudioContextOptions) {
      super(options);
      audioContext = this;
    }
  };
  try {
    run();
  } finally {
    window.AudioContext = Native;
  }
}

function scheduleSuspend() {
  if (!audioContext) return;
  clearTimeout(suspendTimer);
  suspendTimer = setTimeout(() => {
    if (audioContext?.state === "running") {
      void audioContext.suspend().catch(() => undefined);
    }
  }, SOUNDS_SUSPEND_MS);
}

let announcedUpdate: string | undefined;
const announcedLinkedActivities = new Set<string>();

/** Remember each session's activity across notice unmounts when switching tabs. */
export function announceLinkedActivity(
  sessionId: string,
  card: LinkedWorkItemUpdateCard | undefined,
) {
  if (!card || card.status !== "ready") return;
  const key = JSON.stringify([
    sessionId,
    card.kind,
    card.repo.toLowerCase(),
    card.number,
    card.updatedAt,
  ]);
  if (announcedLinkedActivities.has(key)) return;
  announcedLinkedActivities.add(key);
  playCue("linkedActivity", {
    projectId: inboxNotificationProject({ ...card, provider: "github" }).id,
    category: card.kind === "pr" ? "pullRequests" : "issues",
    occurredAt: card.updatedAt,
  });
}

/** One cue per available version, including a later probe of the same build. */
export function announceUpdateAvailable(version: string | null) {
  if (!version) {
    announcedUpdate = undefined;
    return;
  }
  if (announcedUpdate === version) return;
  announcedUpdate = version;
  playCue("updateAvailable");
}

/** Test helper: forget which notification cues already fired and the audio context. */
export function resetSoundCues() {
  announcedUpdate = undefined;
  announcedLinkedActivities.clear();
  clearTimeout(suspendTimer);
  audioContext = undefined;
}
