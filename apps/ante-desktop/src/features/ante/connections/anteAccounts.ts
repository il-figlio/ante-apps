/** Pure model for Ante sign-in accounts: providers, labels, roll-ups. */

export type AnteAccountState = "saved" | "expired" | "missing" | "unknown";

export type AnteAccount = {
  reference: string;
  /** `anthropic` or `anthropic/work`; the argument to `ante auth login`. */
  name: string;
  profile: string;
  label: string;
  state: AnteAccountState;
  usedBy: string[];
};

/** The shape T1's `listAnteCredentials` returns. */
export type RawAnteCredential = {
  reference: string;
  kind?: string;
  name?: string;
  provider?: string;
  label?: string;
  state?: string;
  usedBy?: string[];
};

export type AnteSignInProvider = {
  /** Auth profile, the first segment of `ante auth login`. */
  profile: string;
  /** Provider id in `ante catalog` and in a credential's used_by. */
  catalogId: string;
  label: string;
};

export const ANTE_SIGN_IN_PROVIDERS: AnteSignInProvider[] = [
  { profile: "openai", catalogId: "openai-subscription", label: "OpenAI" },
  {
    profile: "anthropic",
    catalogId: "anthropic-subscription",
    label: "Anthropic",
  },
  { profile: "antix", catalogId: "antix", label: "Antix" },
];

export const ACCOUNT_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const SECRET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/;

/**
 * Why a key cannot be saved under `name`, or null. The key must be one line
 * with no spaces, since the CLI reads one line; the name must be `slug` or
 * `slug/label`.
 */
export function anteKeyProblem(name: string, key: string): string | null {
  if (!SECRET_NAME_PATTERN.test(name))
    return "Use letters, numbers, dots, dashes or underscores for the label.";
  const trimmed = key.trim();
  if (!trimmed) return "Paste the API key first.";
  if (/\s/.test(trimmed)) return "An API key has no spaces or line breaks. Check what you pasted.";
  return null;
}

export function normalizeState(state: string | undefined): AnteAccountState {
  if (state === "valid" || state === "saved") return "saved";
  if (state === "expired") return "expired";
  if (state === "missing") return "missing";
  return "unknown";
}

export function accountStateLabel(state: AnteAccountState): string {
  switch (state) {
    case "saved":
      return "Signed in";
    case "expired":
      return "Sign-in expired";
    case "missing":
      return "Not connected";
    default:
      return "Status unavailable";
  }
}

export function toAnteAccounts(raw: RawAnteCredential[]): AnteAccount[] {
  const accounts: AnteAccount[] = [];
  for (const credential of raw) {
    if (credential.kind && credential.kind !== "oauth") continue;
    const match = /^oauth:([^/]+)(?:\/(.+))?$/.exec(credential.reference);
    if (!match) continue;
    const [, profile, label = ""] = match;
    accounts.push({
      reference: credential.reference,
      name: label ? `${profile}/${label}` : profile,
      profile,
      label,
      state: normalizeState(credential.state),
      usedBy: [...new Set(credential.usedBy ?? [])],
    });
  }
  return accounts.sort((a, b) => a.reference.localeCompare(b.reference));
}

export function validateAccountLabel(
  label: string,
  profile: string,
  existing: AnteAccount[],
): string | null {
  const value = label.trim();
  if (!value) return "Enter an account label.";
  if (!ACCOUNT_LABEL_PATTERN.test(value))
    return "Use letters, numbers, dots, dashes or underscores (up to 64).";
  if (existing.some((a) => a.reference === `oauth:${profile}/${value}`))
    return "That label already exists. Reconnect the saved account instead.";
  return null;
}

export function accountsForProvider(
  accounts: AnteAccount[],
  provider: AnteSignInProvider,
): AnteAccount[] {
  return accounts.filter((a) => a.profile === provider.profile);
}

export type ProviderRollup = {
  status: "Connected" | "Saved" | "Reconnect needed" | "Not connected";
  subtitle: string;
};

/** Assignment alone says nothing about account validity or model availability. */
export function accountAvailability(
  account: AnteAccount,
  provider: AnteSignInProvider,
  hasModels: boolean,
) {
  if (account.state !== "saved") return account.state;
  if (!account.usedBy.length) return "unassigned";
  if (!account.usedBy.includes(provider.catalogId)) return "elsewhere";
  return hasModels ? "ready" : "assigned";
}

export function providerRollup(
  accounts: AnteAccount[],
  provider: AnteSignInProvider,
  hasModels: boolean,
): ProviderRollup {
  const mine = accountsForProvider(accounts, provider);
  const group = (state: ReturnType<typeof accountAvailability>) =>
    mine.filter((a) => accountAvailability(a, provider, hasModels) === state);
  const ready = group("ready");
  const expired = group("expired");
  const describe = (list: AnteAccount[], status: string) => {
    if (!list.length) return "";
    const names = list.map((a) => a.label || (mine.length > 1 ? "Automatic" : "")).filter(Boolean);
    return [status, names.join(", ")].filter(Boolean).join(" · ");
  };
  const parts = [
    describe(ready, "Connected"),
    describe(expired, "Sign-in expired"),
    describe(group("unassigned"), "Unassigned"),
    describe(group("assigned"), "Assigned, no models available"),
    describe(group("elsewhere"), "Assigned to another provider"),
    describe(group("unknown"), "Status unavailable"),
    describe(group("missing"), "Not connected"),
  ];
  return {
    status: ready.length ? "Connected" : expired.length ? "Reconnect needed"
      : mine.some((a) => a.state === "saved") ? "Saved" : "Not connected",
    subtitle: parts.filter(Boolean).join(" · ") || "Not signed in",
  };
}

/** A valid sign-in that no provider pool references: it is saved, not used. */
export function isSavedNotUsed(account: AnteAccount): boolean {
  return account.state === "saved" && account.usedBy.length === 0;
}

/** References already pinned to `catalogId` by other credentials. */
export function currentPoolReferences(
  accounts: AnteAccount[],
  catalogId: string,
): string[] {
  return accounts
    .filter((a) => a.usedBy.includes(catalogId))
    .map((a) => a.reference);
}

/**
 * The pool to write when the user clicks "Use with {Provider}". An existing
 * explicit pool is extended; with none, the provider's effective pool from
 * `ante catalog` (it may hold `env:` or `secret:` entries, not only OAuth) is
 * kept in order so the working account stays first. Only when the catalog
 * gives no pool do the accounts listed as used by the provider stand in.
 */
export function nextPoolReferences(
  existing: string[] | null,
  accounts: AnteAccount[],
  catalogId: string,
  reference: string,
  effective: string[] = [],
): string[] {
  const base =
    existing ??
    (effective.length > 0
      ? effective
      : currentPoolReferences(accounts, catalogId));
  return [...new Set([...base, reference])];
}
