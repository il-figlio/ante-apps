import {
  announceStored,
  storeItem,
  subscribeStored,
} from "../../../shared/lib/storedChange";

const KEY = "ante-desktop.sessionsNeedsYouFirst";

/** Whether chats that need the person, and working ones, lead the list. On until turned off. */
export function loadNeedsYouFirst(): boolean {
  try {
    return localStorage.getItem(KEY) !== "0";
  } catch {
    return true;
  }
}

export function saveNeedsYouFirst(on: boolean): void {
  try {
    storeItem(KEY, on ? "1" : "0");
  } catch {
    // private mode / quota
  }
  announceStored(KEY);
}

export function subscribeNeedsYouFirst(onChange: () => void): () => void {
  return subscribeStored(KEY, onChange);
}
