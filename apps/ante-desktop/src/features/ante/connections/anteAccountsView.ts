/**
 * Pure view model for the picker's "Accounts" section and the first-run
 * empty state: what is connected, what needs reconnecting, and which other
 * catalog providers could be connected. No React, no I/O.
 */
import { mayAnteSignIn } from "../../../shared/lib/accountSignIn";
import {
  anteProviderDisplayName,
  isUsableCredentialState,
  type AnteCatalogProvider,
  type AnteCredential,
} from "../../../integrations/harness/providers/ante/anteProtocol";
import { findModelEntry } from "@ante/models";
import {
  ANTE_SIGN_IN_PROVIDERS,
  providerRollup,
  toAnteAccounts,
  type AnteAccount,
  type AnteSignInProvider,
} from "./anteAccounts";

export type AccountAction =
  | { kind: "signin"; name: string; text: string }
  | { kind: "reconnect"; name: string; text: string }
  | { kind: "use"; name: string; catalogId: string; text: string }
  | { kind: "add"; profile: string; text: string }
  | { kind: "signout"; name: string; reference: string; text: string };

export type AccountRowStatus = "connected" | "expired" | "saved" | "none";

export type AccountRow = {
  profile: string;
  catalogId: string;
  title: string;
  status: AccountRowStatus;
  /** `Connected · personal`, `Sign-in expired`, `Not signed in`. */
  summary: string;
  /** The one compact button beside the row; none when all is well. */
  primary?: AccountAction;
  /** Everything else, in the row's overflow menu. */
  menu: AccountAction[];
};

export type MoreProvider = {
  id: string;
  title: string;
  /** `oauth` providers sign in; `apikey` providers need a key in Settings. */
  kind: "oauth" | "apikey";
  /** The `ante auth login` argument for `oauth` providers. */
  profile?: string;
  /** The environment variable or stored-secret name for `apikey` providers. */
  envVar?: string;
  secretName?: string;
};

export type AccountsView = {
  rows: AccountRow[];
  more: MoreProvider[];
  /** Distinct catalog providers offering models through at least one usable account or key. */
  readyCount: number;
  /** Active routes that the built-in sign-in cards would otherwise omit. */
  otherReady: { id: string; title: string; method: string }[];
  /** At least one credential `ante auth list` reports as valid. */
  hasValidCredential: boolean;
  /** At least one provider that can contribute a model to the picker. */
  hasUsableRoute: boolean;
  /** One-line summary for the collapsed section header. */
  headline: string;
};

export function accountRowStatusText(
  accounts: AnteAccount[],
  provider: AnteSignInProvider,
  hasModels: boolean,
): {
  status: AccountRowStatus;
  summary: string;
} {
  const rollup = providerRollup(accounts, provider, hasModels);
  const status = {
    Connected: "connected", Saved: "saved", "Reconnect needed": "expired", "Not connected": "none",
  } as const;
  return { status: status[rollup.status], summary: rollup.subtitle };
}

export function signInTitle(provider: AnteSignInProvider) {
  return anteProviderDisplayName({ id: provider.catalogId, displayName: provider.label });
}

/** The same availability rule as buildAnteModels. A saved login may still be
 * unassigned, or point at a provider absent from the current catalog. */
function assignedFor(provider: AnteCatalogProvider, credentials: AnteCredential[]) {
  return credentials.filter((c) => c.usedBy.includes(provider.id) && isUsableCredentialState(c.state));
}

function poolKind(entry: string): { kind: string; name: string } {
  const colon = entry.indexOf(":");
  return colon > 0
    ? { kind: entry.slice(0, colon), name: entry.slice(colon + 1) }
    : { kind: "", name: entry };
}

/** Providers without a usable credential, each with the way to connect it. */
export function moreProviders(
  providers: AnteCatalogProvider[],
  credentials: AnteCredential[],
  excludeCatalogIds: string[],
): MoreProvider[] {
  const out: MoreProvider[] = [];
  for (const provider of providers) {
    if (provider.models.length === 0) continue;
    if (excludeCatalogIds.includes(provider.id)) continue;
    if (assignedFor(provider, credentials).length) continue;
    const entries = provider.credentialPool.map(poolKind);
    const oauth = entries.find((e) => e.kind === "oauth" && mayAnteSignIn(e.name));
    // Nothing here could connect it: its only way in is a sign-in this build leaves out.
    if (!oauth && entries.length > 0 && entries.every((e) => e.kind === "oauth")) continue;
    const title = anteProviderDisplayName(provider, providers);
    if (oauth) {
      out.push({
        id: provider.id,
        title,
        kind: "oauth",
        profile: oauth.name.split("/")[0],
      });
      continue;
    }
    out.push({
      id: provider.id,
      title,
      kind: "apikey",
      envVar: entries.find((e) => e.kind === "env")?.name,
      secretName: entries.find((e) => e.kind === "secret")?.name,
    });
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

export function buildAccountsView(
  providers: AnteCatalogProvider[],
  credentials: AnteCredential[],
): AccountsView {
  const accounts = toAnteAccounts(credentials);
  const rows: AccountRow[] = ANTE_SIGN_IN_PROVIDERS.flatMap((provider) => {
    const mine = accounts.filter((a) => a.profile === provider.profile);
    const hasModels = providers.some((p) => p.id === provider.catalogId && p.models.length > 0);
    const offered = mayAnteSignIn(provider.profile);
    // Left out of this build, unless someone signed in with `ante auth login` in a terminal: Ante
    // keeps using that login, so it is shown and can be signed out, and nothing else.
    if (!offered && mine.length === 0) return [];
    const { status, summary } = accountRowStatusText(mine, provider, hasModels);
    const actions: AccountAction[] = [];
    if (mine.length === 0) {
      actions.push({ kind: "signin", name: provider.profile, text: "Sign in" });
    }
    for (const account of offered ? mine : []) {
      const who = account.label ? ` ${account.label}` : "";
      if (account.state === "expired") {
        actions.push({
          kind: "reconnect",
          name: account.name,
          text: `Reconnect${who}`,
        });
      } else if (account.state !== "saved") {
        actions.push({ kind: "signin", name: account.name, text: `Sign in${who}` });
      } else if (hasModels && account.usedBy.length === 0) {
        actions.push({
          kind: "use",
          name: account.name,
          catalogId: provider.catalogId,
          text: `Use${who || " this"} account with ${provider.label}`,
        });
      }
    }
    if (mine.length > 0) {
      if (offered) actions.push({ kind: "add", profile: provider.profile, text: "Add account" });
      for (const account of mine) {
        actions.push({
          kind: "signout",
          name: account.name,
          reference: account.reference,
          text: `Sign out${account.label ? ` ${account.label}` : ""}`,
        });
      }
    }
    // Keep the precise account name for both the picker and first-run reconnect.
    const primary = status === "connected" ? undefined : actions.find((action) =>
      status === "expired" ? action.kind === "reconnect" :
        action.kind === "signin" || action.kind === "use",
    );
    const menu = actions.filter((action) => action !== primary);
    return [
      {
        profile: provider.profile,
        catalogId: provider.catalogId,
        title: signInTitle(provider),
        status,
        summary,
        primary,
        menu,
      },
    ];
  });
  const more = moreProviders(
    providers,
    credentials,
    ANTE_SIGN_IN_PROVIDERS.map((p) => p.catalogId),
  );
  const hasValidCredential = credentials.some((c) =>
    isUsableCredentialState(c.state),
  );
  const ready = new Map<string, string>();
  const otherReady: AccountsView["otherReady"] = [];
  for (const provider of providers) {
    if (!provider.models.length) continue;
    const usable = assignedFor(provider, credentials);
    if (!usable.length || ready.has(provider.id)) continue;
    const row = rows.find((r) => r.catalogId === provider.id);
    const title = row?.title ?? anteProviderDisplayName(provider, providers);
    ready.set(provider.id, title);
    const keyed = usable.some((c) => /^(api[-_]?key|api|key|env|secret)$/i.test(c.kind));
    if (keyed || row?.status !== "connected") {
      const signedIn = usable.some((c) => c.kind === "oauth");
      otherReady.push({
        id: provider.id, title,
        method: keyed ? "API key" : signedIn ? "Sign-in" : "Configured",
      });
    }
  }
  const expired = rows.filter((r) => r.status === "expired");
  const parts: string[] = [];
  if (ready.size) parts.push([...ready.values()].join(", "));
  if (expired.length) parts.push(`${expired.map((r) => r.title).join(", ")} sign-in expired`);
  return {
    rows,
    more,
    hasValidCredential,
    readyCount: ready.size,
    otherReady,
    hasUsableRoute: ready.size > 0,
    headline: parts.length ? parts.join(" · ") : "Not connected",
  };
}

/** Group headings (for tests and the empty state) that need a reconnect. */
export function expiredRows(view: AccountsView): AccountRow[] {
  return view.rows.filter(
    (r) =>
      r.primary?.kind === "reconnect" ||
      r.menu.some((a) => a.kind === "reconnect"),
  );
}

export type DefaultModelOption = {
  /** `provider~model`, or "" for Ante's own default. */
  value: string;
  provider: string;
  providerName: string;
  model: string;
  modelName: string;
};

export const encodeDefaultModel = (provider: string, model: string) =>
  `${provider}~${model}`;

export function decodeDefaultModel(
  value: string,
): { provider: string; model: string } | null {
  const at = value.indexOf("~");
  return at > 0 && at < value.length - 1
    ? { provider: value.slice(0, at), model: value.slice(at + 1) }
    : null;
}

/**
 * Every model of a provider that has a usable credential, named by the model
 * registry when it knows the model. A saved default whose provider is not
 * connected stays in the list so the setting shows what Ante will try.
 */
export function defaultModelOptions(
  providers: AnteCatalogProvider[],
  credentials: AnteCredential[],
  saved?: { provider: string | null; model: string | null },
): DefaultModelOption[] {
  const out: DefaultModelOption[] = [];
  for (const provider of providers) {
    if (!assignedFor(provider, credentials).length) continue;
    const providerName = anteProviderDisplayName(provider, providers);
    for (const model of provider.models) {
      out.push({
        value: encodeDefaultModel(provider.id, model.id),
        provider: provider.id,
        providerName,
        model: model.id,
        modelName: findModelEntry(model.id)?.name ?? model.displayName ?? model.id,
      });
    }
  }
  if (
    saved?.provider &&
    saved.model &&
    !out.some((o) => o.value === encodeDefaultModel(saved.provider!, saved.model!))
  ) {
    const known = providers.find((p) => p.id === saved.provider);
    const reason = known && assignedFor(known, credentials).length ? "model unavailable" : "not connected";
    out.unshift({
      value: encodeDefaultModel(saved.provider, saved.model),
      provider: saved.provider,
      providerName: known ? anteProviderDisplayName(known, providers) : saved.provider,
      model: saved.model,
      modelName: `${findModelEntry(saved.model)?.name ?? saved.model} (${reason})`,
    });
  }
  return out;
}
