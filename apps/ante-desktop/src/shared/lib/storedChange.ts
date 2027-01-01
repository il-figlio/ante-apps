let failing = false;
const failureListeners = new Set<() => void>();

function setFailing(next: boolean): void {
  if (failing === next) return;
  failing = next;
  for (const listener of [...failureListeners]) listener();
}

type Store = Pick<Storage, "getItem" | "setItem">;

/** What a reader could not use in full, by key. */
const unread = new Map<string, string>();

/** The names for old texts of a key. In front, since some lists are found by how their keys begin. */
const keptKey = (key: string, n: number): string => `ante.kept${n > 1 ? n : ""}:${key}`;
const KEPT_MAX = 5;

/** Whether `from` has an entry that `to` is missing. Values are not compared: readers put some in another form. */
function lost(from: unknown, to: unknown): boolean {
  if (!from || typeof from !== "object") return false;
  const same = !!to && typeof to === "object" && Array.isArray(to) === Array.isArray(from);
  if (Array.isArray(from))
    return !same ? from.length > 0 : (to as unknown[]).length < from.length || from.some((entry, i) => lost(entry, (to as unknown[])[i]));
  return Object.entries(from).some(([key, value]) =>
    same && key in to ? lost(value, (to as Record<string, unknown>)[key]) : !!value && (typeof value !== "object" || Object.keys(value).length > 0),
  );
}

/**
 * For readers that leave out entries they cannot use: `used` is what they made of `parsed`, the value of `key`. When
 * something is missing in it, the next `storeItem` keeps the old text. Returns `used`.
 */
export function readInPart<T>(key: string, parsed: unknown, used: T, storage?: Store): T {
  if (lost(parsed, used)) {
    const raw = (storage ?? localStorage).getItem(key);
    if (raw !== null) unread.set(key, raw);
  }
  return used;
}

/** Whether the reader of a list or an object starts from nothing with this text. */
function useless(raw: string, next: string | null): boolean {
  if (next !== null && !/^[[{]/.test(next)) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return next !== null && (!parsed || typeof parsed !== "object" || Array.isArray(parsed) !== next.startsWith("["));
  } catch {
    return true;
  }
}

/** Puts a text that could not be read under a second key. Throws when that fails: then it must not be replaced. */
function keepUnread(key: string, next: string | null, storage: Store): void {
  const raw = storage.getItem?.(key);
  if (!raw || raw === "null" || raw === next || (unread.get(key) !== raw && !useless(raw, next))) return;
  for (let n = 1; ; n += 1) {
    const there = storage.getItem(keptKey(key, n));
    if (there === raw) return;
    // The first ones stay. The last place is for the newest.
    if (there === null || n === KEPT_MAX) return storage.setItem(keptKey(key, n), raw);
  }
}

function write(key: string, action: () => void): void {
  try {
    action();
  } catch (error) {
    setFailing(typeof localStorage !== "undefined");
    throw error;
  }
  setFailing(false);
  unread.delete(key);
}

/**
 * Every setting and list that lives in localStorage is written with this. It throws as `setItem` does, and the app
 * says that it failed, so a caller that goes on without it does not have to. The next write that works ends that.
 * What was there and could not be read is kept under another key first.
 */
export function storeItem(key: string, value: string, storage?: Store): void {
  write(key, () => {
    const store = storage ?? localStorage;
    keepUnread(key, value, store);
    store.setItem(key, value);
  });
}

/** Removes a list or an object, as `storeItem` replaces one. */
export function dropItem(key: string): void {
  write(key, () => {
    keepUnread(key, null, localStorage);
    localStorage.removeItem(key);
  });
}

/** Whether the last write failed. */
export const storageFailing = (): boolean => failing;

export function subscribeStorageFailing(listener: () => void): () => void {
  failureListeners.add(listener);
  return () => void failureListeners.delete(listener);
}

const EVENT = "ante:stored-change";

/** Tells this window that a localStorage key was saved. Other windows hear it from the browser. */
export function announceStored(key: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(EVENT, { detail: key }));
}

/** Calls `onChange` when this window (`announceStored`) or another one saves the key. */
export function subscribeStored(key: string, onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    // No key: everything was cleared.
    if (event.key === key || event.key === null) onChange();
  };
  const onHere = (event: Event) => {
    if ((event as CustomEvent<string>).detail === key) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(EVENT, onHere);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(EVENT, onHere);
  };
}
