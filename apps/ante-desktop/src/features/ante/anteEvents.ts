/**
 * Opening Settings › Accounts from outside the Settings view (the model
 * picker's "Manage accounts…" and API-key "Connect" actions). App.tsx owns
 * the settings section state and listens for this event.
 */
export const OPEN_ANTE_ACCOUNTS_EVENT = "ante:open-accounts-settings";

let focusProvider: string | null = null;

/** Ask the app to open Settings › Accounts, optionally at one provider. */
export function openAnteAccountsSettings(providerId?: string): void {
  focusProvider = providerId ?? null;
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(OPEN_ANTE_ACCOUNTS_EVENT, { detail: { providerId } }),
  );
}

/** The provider the Accounts section should scroll to, once. */
export function takeAnteAccountsFocus(): string | null {
  const id = focusProvider;
  focusProvider = null;
  return id;
}
