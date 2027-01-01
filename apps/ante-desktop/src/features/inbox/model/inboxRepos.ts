/**
 * Which GitHub repositories the Inbox reads. The default per project is its
 * `origin` repo (detected in Rust). The user can switch a detected repo off
 * and add other repos by `owner/name`; only enabled and added repos are
 * fetched. A fork's parent is never watched unless added here.
 */

import { announceStored, readInPart, storeItem, subscribeStored } from "../../../shared/lib/storedChange";

const KEY = "ante-desktop.inboxRepos";

export type InboxRepoSettings = {
  /** Detected repos the user switched off, as `owner/name`. */
  disabled: string[];
  /** Repos the user added by hand, as `owner/name`. */
  added: string[];
};

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const includesRepo = (list: readonly string[], repo: string) =>
  list.some((item) => sameRepo(item, repo));

function withoutRepo(list: readonly string[], repo: string): string[] {
  return list.filter((item) => !sameRepo(item, repo));
}

/**
 * `owner/name` from what the user typed. Also takes a pasted
 * `https://github.com/owner/name` URL or a trailing `.git`. Null when it is
 * not a repository reference.
 */
export function parseInboxRepo(input: string): string | null {
  let text = input.trim();
  const url = text.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/(.+)$/i);
  if (url) text = url[1]!;
  text = text.replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = text.split("/");
  if (parts.length !== 2) return null;
  const [owner, name] = parts as [string, string];
  if (owner.length > 39 || name.length > 100) return null;
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner)) return null;
  if (name === "." || name === ".." || !/^[A-Za-z0-9._-]+$/.test(name)) {
    return null;
  }
  return `${owner}/${name}`;
}

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const repo = parseInboxRepo(item);
    if (repo && !includesRepo(out, repo)) out.push(repo);
  }
  return out;
}

export function loadInboxRepoSettings(): InboxRepoSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { disabled: [], added: [] };
    const parsed = JSON.parse(raw) as Partial<InboxRepoSettings> | null;
    return readInPart(KEY, parsed, {
      disabled: cleanList(parsed?.disabled),
      added: cleanList(parsed?.added),
    });
  } catch {
    return { disabled: [], added: [] };
  }
}

/** False when it is not saved. */
export function saveInboxRepoSettings(settings: InboxRepoSettings): boolean {
  try {
    storeItem(KEY, JSON.stringify(settings));
  } catch {
    return false;
  }
  announceStored(KEY);
  return true;
}

export function subscribeInboxRepoSettings(onChange: () => void) {
  return subscribeStored(KEY, onChange);
}

export function isInboxRepoEnabled(
  settings: InboxRepoSettings,
  repo: string,
): boolean {
  return !includesRepo(settings.disabled, repo);
}

/** Switch an auto-detected repo on or off. */
export function setInboxRepoEnabled(
  settings: InboxRepoSettings,
  repo: string,
  enabled: boolean,
): InboxRepoSettings {
  const disabled = withoutRepo(settings.disabled, repo);
  return { ...settings, disabled: enabled ? disabled : [...disabled, repo] };
}

export type AddInboxRepoResult =
  | { ok: true; settings: InboxRepoSettings; repo: string }
  | { ok: false; error: string };

/**
 * Add a repo by hand. A repo that is already auto-detected or already added
 * is reported rather than duplicated; adding a detected repo that was
 * switched off switches it back on.
 */
export function addInboxRepo(
  settings: InboxRepoSettings,
  input: string,
  detected: readonly string[] = [],
): AddInboxRepoResult {
  const repo = parseInboxRepo(input);
  if (!repo) {
    return { ok: false, error: "Enter a repository as owner/name." };
  }
  if (includesRepo(settings.added, repo)) {
    return { ok: false, error: `${repo} is already in the list.` };
  }
  if (includesRepo(detected, repo)) {
    if (isInboxRepoEnabled(settings, repo)) {
      return { ok: false, error: `${repo} is already detected.` };
    }
    return {
      ok: true,
      repo,
      settings: setInboxRepoEnabled(settings, repo, true),
    };
  }
  return { ok: true, repo, settings: { ...settings, added: [...settings.added, repo] } };
}

export function removeInboxRepo(
  settings: InboxRepoSettings,
  repo: string,
): InboxRepoSettings {
  return { ...settings, added: withoutRepo(settings.added, repo) };
}

/**
 * Repos to fetch: detected ones that are switched on, then the added ones.
 * One entry per repo, whatever the case it was written in.
 */
export function inboxReposToFetch(
  detected: readonly string[],
  settings: InboxRepoSettings,
): string[] {
  const out: string[] = [];
  for (const repo of [
    ...detected.filter((item) => isInboxRepoEnabled(settings, item)),
    ...settings.added,
  ]) {
    if (!includesRepo(out, repo)) out.push(repo);
  }
  return out;
}
