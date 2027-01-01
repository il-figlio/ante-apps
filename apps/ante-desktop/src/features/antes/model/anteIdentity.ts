import { storeItem } from "../../../shared/lib/storedChange";
import {
  defaultIdentity,
  resolveIdentity,
  validateIdentity,
  type AnteIdentity,
} from "@ante/identity";
import { invoke } from "@tauri-apps/api/core";
import { writeAgentFile } from "./anteFiles";
import { ANTE_LOOKS_CHANGE_EVENT, ANTE_LOOKS_KEY, lookFor, reloadAnteLooks } from "./anteLooks";

/**
 * Each Ante's pixel identity: `identity.json` in its folder in the app's data
 * directory, beside SOUL.md and MEMORY.md. A fallback in localStorage keeps
 * edits when the file cannot be written, until the next successful save.
 */
export const IDENTITY_FILE = "identity.json";
export const IDENTITY_FALLBACK_KEY = "ante-desktop:ante-identities";
const CHANGED = "ante-desktop:ante-identity-changed";
/** Fired on `window` whenever any Ante's identity (or the looks setting) changes. */
export const ANTE_IDENTITY_CHANGED = CHANGED;
let version = 0;

/** Bumps on every identity change, for snapshots that derive from identities. */
export function anteIdentityVersion(): number {
  return version;
}

type Base = { color?: string };

/** The file's text as an identity-shaped value; anything unreadable is nothing. */
export function parseIdentityFile(text: string | null): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function serializeIdentity(identity: AnteIdentity): string {
  return `${JSON.stringify(identity, null, 2)}\n`;
}

function readFallback(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(localStorage.getItem(IDENTITY_FALLBACK_KEY) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeFallback(id: string, identity: AnteIdentity | null) {
  const all = readFallback();
  if (identity) all[id] = identity;
  else delete all[id];
  try {
    storeItem(IDENTITY_FALLBACK_KEY, JSON.stringify(all));
  } catch {
    // Storage full or blocked: the identity lasts for this session only.
  }
}

/** What each Ante has saved, once loaded; `null` is "loaded, nothing saved". */
const saved = new Map<string, AnteIdentity | null>();
const loading = new Map<string, Promise<void>>();
const writing = new Map<string, Promise<void>>();
const resolved = new Map<string, AnteIdentity>();
const listeners = new Set<() => void>();

function changed() {
  version += 1;
  resolved.clear();
  for (const listener of listeners) listener();
  try {
    window.dispatchEvent(new CustomEvent(CHANGED));
  } catch {
    // No window (a test without a DOM).
  }
}

function accept(stored: unknown): AnteIdentity | null {
  const check = validateIdentity(stored);
  return check.ok ? check.value : null;
}

/**
 * What the Ante saved, read without side effects: `ante_peek_identity` never
 * creates, adopts or signs anything in its folder. Names and avatars are drawn
 * on every path, including before an Ante's files are reviewed, so the read
 * behind them must not be able to change those files.
 */
async function read(id: string): Promise<AnteIdentity | null> {
  // A failed save can leave an older, valid file behind.
  const fallback = accept(readFallback()[id]);
  if (fallback) return fallback;
  try {
    const text = await invoke<string | null>("ante_peek_identity", { ante: id });
    return accept(parseIdentityFile(text));
  } catch {
    return null;
  }
}

/** Loads (once) what this Ante saved. */
export function loadAnteIdentity(id: string): Promise<void> {
  return loading.get(id) ?? (saved.has(id) ? Promise.resolve() : refreshIdentity(id));
}

function refreshIdentity(id: string): Promise<void> {
  const pending = read(id).then((identity) => {
    if (loading.get(id) !== pending) return;
    loading.delete(id);
    const previous = saved.get(id);
    saved.set(id, identity);
    if (previous || identity) changed();
  });
  loading.set(id, pending);
  return pending;
}

// The Ante looks setting changes what every Ante draws, here or in another window.
if (typeof window !== "undefined") {
  window.addEventListener(ANTE_LOOKS_CHANGE_EVENT, changed);
  window.addEventListener("storage", (event) => {
    if (event.key === CHANGED && event.newValue) {
      const id = event.newValue;
      if (!writing.has(id) && (saved.has(id) || loading.has(id))) void refreshIdentity(id);
      return;
    }
    if (event.key !== ANTE_LOOKS_KEY) return;
    reloadAnteLooks();
    // Everything that follows the setting in this window, settings rows too.
    window.dispatchEvent(new CustomEvent(ANTE_LOOKS_CHANGE_EVENT));
  });
}

/**
 * The identity to draw right now, without waiting, as the Ante looks setting
 * says: the plain Ante, a random variation, or the Ante's own (what it saved
 * if it has loaded, else the default derived from its id). Starts the load on
 * first call. With `own`, always the Ante's own, for the customizer that
 * edits it. The same object comes back until something changes, as a store
 * snapshot.
 */
export function anteIdentityFor(
  id: string,
  base: Base = {},
  { own = false }: { own?: boolean } = {},
): AnteIdentity {
  const key = `${id}|${base.color ?? ""}|${own ? "own" : "drawn"}`;
  const hit = resolved.get(key);
  if (hit) return hit;
  void loadAnteIdentity(id);
  const mine = resolveIdentity(saved.get(id), id, base);
  const identity = own ? mine : lookFor(id, mine);
  resolved.set(key, identity);
  return identity;
}

/** Like `anteIdentityFor`, once it has loaded. */
export async function loadedAnteIdentity(id: string, base: Base = {}): Promise<AnteIdentity> {
  await loadAnteIdentity(id);
  return anteIdentityFor(id, base);
}

/** The customizer saves on every click. Commit each Ante's edits in click order. */
export async function saveAnteIdentity(id: string, identity: AnteIdentity): Promise<void> {
  const check = validateIdentity(identity);
  if (!check.ok) throw new Error(`Invalid identity: ${check.errors.join("; ")}`);
  const value = check.value;
  loading.delete(id);
  saved.set(id, value);
  const pending = (writing.get(id) ?? Promise.resolve()).then(async () => {
    try {
      await writeAgentFile(id, IDENTITY_FILE, serializeIdentity(value));
      if (id in readFallback()) writeFallback(id, null);
    } catch {
      writeFallback(id, value);
    }
  });
  writing.set(id, pending);
  changed();
  await pending;
  if (writing.get(id) !== pending) return;
  writing.delete(id);
  // Notify other webviews after persistence. Removing the signal lets a
  // second edit of the same Ante send another storage event.
  try {
    localStorage.setItem(CHANGED, id);
    localStorage.removeItem(CHANGED);
  } catch {
    // Storage is unavailable in this webview.
  }
}

/** Back to the default derived from the id. */
export async function resetAnteIdentity(id: string, base: Base = {}): Promise<AnteIdentity> {
  const identity = defaultIdentity(id, base);
  await saveAnteIdentity(id, identity);
  return identity;
}

export function subscribeAnteIdentity(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

/** Forgets everything loaded; for tests. */
export function clearAnteIdentityCache() {
  saved.clear();
  loading.clear();
  resolved.clear();
}
