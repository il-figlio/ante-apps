import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect } from "react";
import { isMainWindow } from "../../platform/tauri/mainWindow";
import { SOUNDS_CHANGE_EVENT, loadSoundsEnabled } from "../settings/model/sounds";
import { asItem, notifyItemsChanged, type Item } from "./items";
import { invalidateNotes, type Note } from "./notes";

export const ITEM_REMINDER_EVENT = "ante-desktop:item-reminder";
/** Emitted by the Rust background scheduler after it claims and announces. */
export const REMINDERS_FIRED_EVENT = "ante-desktop:item-reminders-fired";

/**
 * Item reminders are fired by the Rust scheduler (F-8), which runs whenever the
 * app process is alive, with or without a window: it claims due rows in SQLite
 * (`reminded_at`), shows the native notification and emits
 * [`REMINDERS_FIRED_EVENT`]. The webview no longer polls or notifies, so it can
 * never double-fire; it only refreshes the UI and reports the sound setting.
 */
export function handleRemindersFired(fired: Note[]): Item[] {
  const items = fired.map(asItem);
  if (items.length === 0) return items;
  invalidateNotes();
  notifyItemsChanged();
  window.dispatchEvent(new CustomEvent(ITEM_REMINDER_EVENT, { detail: items }));
  return items;
}

function reportSound() {
  void invoke("schedule_configure", { sound: loadSoundsEnabled() }).catch(() => undefined);
}

/** Mount once in the app shell. */
export function useItemReminders() {
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    // Every window refreshes its own Notes view when the scheduler fires.
    void listen<Note[]>(REMINDERS_FIRED_EVENT, (event) => handleRemindersFired(event.payload))
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
    // The scheduler is one per app; only the main window reports preferences,
    // and a reminder that fired while no window existed shows on next mount.
    const main = isMainWindow();
    if (main) {
      reportSound();
      window.addEventListener(SOUNDS_CHANGE_EVENT, reportSound);
    }
    invalidateNotes();
    return () => {
      disposed = true;
      unlisten?.();
      if (main) window.removeEventListener(SOUNDS_CHANGE_EVENT, reportSound);
    };
  }, []);
}
