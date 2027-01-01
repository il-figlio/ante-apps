import { mayAnteSignIn } from "../../../shared/lib/accountSignIn";
import { useEffect, useRef, useState } from "react";
import { addAnteKey, refreshAnteAccounts, setAnteDefaultModel, signInAnte, signOutAnte, useAnteAccountWith, dismissAnteAuthMessage } from "../connections/anteAuthController";
import { anteDefaultModelGet } from "../anteApi";
import {
  decodeDefaultModel,
  defaultModelOptions,
  encodeDefaultModel,
  signInTitle,
  type MoreProvider,
} from "../connections/anteAccountsView";
import { anteKeyProblem } from "../connections/anteAccounts";
import { ProviderLogo } from "../../providers/ui/ProviderLogo";
import { SearchableSelect } from "../../../shared/ui/SearchableSelect";
import { takeAnteAccountsFocus, OPEN_ANTE_ACCOUNTS_EVENT } from "../anteEvents";
import {
  ANTE_SIGN_IN_PROVIDERS,
  accountAvailability,
  accountStateLabel,
  accountsForProvider,
  isSavedNotUsed,
  providerRollup,
  toAnteAccounts,
  validateAccountLabel,
  type AnteAccount,
  type AnteSignInProvider,
} from "../connections/anteAccounts";
import { AccountAlert } from "./AccountAlert";
import { AnteAuthRunBanner } from "./AnteAuthRunBanner";
import { inputClass, Pill, SmallButton } from "./primitives";
import { useAnteAuth } from "./useAnteAuth";

/** Settings › Accounts. State and sign-in are shared with the model picker. */
export function AnteConnectionsSection({ cwd }: { cwd: string }) {
  const { snapshot, view, auth } = useAnteAuth();
  const accounts = toAnteAccounts(snapshot.credentials);
  const [confirmLogout, setConfirmLogout] = useState<string | null>(null);
  const focusRef = useRef<HTMLElement | null>(null);
  const [focusId, setFocusId] = useState<string | null>(takeAnteAccountsFocus);
  // A provider opened from elsewhere, such as the model picker, starts with its key field open.
  const [keyFor, setKeyFor] = useState<string | null>(focusId);
  const busy = auth.active != null;

  // "Connect" in the picker opens this section at one provider.
  useEffect(() => {
    const onOpen = () => {
      const requested = takeAnteAccountsFocus();
      setFocusId(requested);
      if (requested) setKeyFor(requested);
    };
    window.addEventListener(OPEN_ANTE_ACCOUNTS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_ANTE_ACCOUNTS_EVENT, onOpen);
  }, []);
  useEffect(() => {
    if (focusId && focusRef.current)
      focusRef.current.scrollIntoView({ block: "center" });
  }, [focusId, snapshot.loaded]);

  const providerLabel = (p: AnteSignInProvider) => p.label;
  const useWith = (provider: AnteSignInProvider, account: AnteAccount) =>
    useAnteAccountWith(provider.catalogId, providerLabel(provider), account.reference);

  return (
    <div className="flex flex-col gap-8">
      <div className="flex items-center gap-3">
        <SmallButton
          onClick={() => void refreshAnteAccounts()}
          disabled={snapshot.loading || busy}
        >
          {snapshot.loading ? "Refreshing…" : "Refresh accounts"}
        </SmallButton>
      </div>
      {snapshot.error ? <AccountAlert source="accounts" error={snapshot.error} /> : null}
      {auth.error ? (
        <AccountAlert error={auth.error}>
          <button type="button" className="underline" onClick={dismissAnteAuthMessage}>
            Dismiss
          </button>
        </AccountAlert>
      ) : null}
      {auth.notice ? (
        <p role="status" className="text-[12px] text-content/70 [overflow-wrap:anywhere]">
          {auth.notice}
        </p>
      ) : null}
      {auth.active ? <AnteAuthRunBanner active={auth.active} /> : null}
      <DefaultModelSection />
      {view.otherReady.length > 0 ? (
        <section>
          <h2 className="pb-2 text-[13px] font-semibold text-content">Ready providers</h2>
          {view.otherReady.map((provider) => (
            <div key={provider.id} className="flex items-center gap-2 py-1.5 text-[13px] text-content">
              <ProviderLogo provider={provider.id} name={provider.title} className="size-4" />
              {provider.title}
              <span className="text-[12px] text-content/65">{provider.method}</span>
              <Pill>Ready</Pill>
            </div>
          ))}
        </section>
      ) : null}
      {ANTE_SIGN_IN_PROVIDERS.filter(
        (provider) => mayAnteSignIn(provider.profile) || accountsForProvider(accounts, provider).length > 0,
      ).map((provider) => (
        <ProviderCard
          key={provider.profile}
          provider={provider}
          accounts={accounts}
          hasModels={snapshot.providers.some((p) => p.id === provider.catalogId && p.models.length > 0)}
          busy={busy}
          confirmLogout={confirmLogout}
          onConfirmLogout={setConfirmLogout}
          onSignIn={(name) => void signInAnte(name, cwd)}
          onSignOut={(account) => {
            setConfirmLogout(null);
            void signOutAnte(account.name, account.reference, cwd);
          }}
          onUseWith={(p, a) => void useWith(p, a)}
        />
      ))}
      {view.more.length > 0 ? (
        <section>
          <h2 className="text-[13px] font-semibold text-content">
            Other providers
          </h2>
          <p className="pb-2.5 pt-1 text-[12px] leading-relaxed text-content/65">
            Choose a provider to sign in or add its API key. Ante keeps keys in its own credential store. Ante Desktop does not save or show them.
          </p>
          <div className="overflow-hidden rounded-xl border border-content/10 bg-content/3">
            {view.more.map((provider) => (
              <div
                key={provider.id}
                ref={(node) => {
                  if (provider.id === focusId) focusRef.current = node;
                }}
                className={`flex items-start gap-3 border-b border-content/5 px-4 py-3.5 last:border-b-0 ${
                  provider.id === focusId ? "bg-content/5" : ""
                }`}
              >
                <span className="mt-0.5 text-content/70">
                  <ProviderLogo provider={provider.id} name={provider.title} className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-content">
                    {provider.title}
                  </div>
                  {provider.kind === "oauth" ? (
                    <p className="mt-1 text-[12px] leading-relaxed text-content/65">
                      Not connected
                    </p>
                  ) : provider.secretName ? (
                    keyFor === provider.id ? (
                      <ApiKeyForm
                        provider={provider}
                        busy={busy}
                        cwd={cwd}
                        onDone={() => setKeyFor((open) => (open === provider.id ? null : open))}
                      />
                    ) : (
                      <p className="mt-1 text-[12px] leading-relaxed text-content/65">
                        Uses an API key
                      </p>
                    )
                  ) : (
                    <p className="mt-1 text-[12px] leading-relaxed text-content/65">
                      {provider.envVar
                        ? `Needs an API key in ${provider.envVar} when Ante starts.`
                        : "Needs an API key."}
                    </p>
                  )}
                </div>
                {provider.kind === "oauth" && provider.profile ? (
                  <SmallButton
                    disabled={busy}
                    onClick={() => void signInAnte(provider.profile!, cwd)}
                  >
                    Sign in
                  </SmallButton>
                ) : provider.secretName && keyFor !== provider.id ? (
                  <SmallButton disabled={busy} onClick={() => setKeyFor(provider.id)}>
                    Add key
                  </SmallButton>
                ) : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

function ProviderCard({
  provider,
  accounts,
  hasModels,
  busy,
  confirmLogout,
  onConfirmLogout,
  onSignIn,
  onSignOut,
  onUseWith,
}: {
  provider: AnteSignInProvider;
  accounts: AnteAccount[];
  hasModels: boolean;
  busy: boolean;
  confirmLogout: string | null;
  onConfirmLogout: (reference: string | null) => void;
  onSignIn: (name: string) => void;
  onSignOut: (account: AnteAccount) => void;
  onUseWith: (provider: AnteSignInProvider, account: AnteAccount) => void;
}) {
  const mine = accountsForProvider(accounts, provider);
  const rollup = providerRollup(accounts, provider, hasModels);
  const offered = mayAnteSignIn(provider.profile);
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const problem = label
    ? validateAccountLabel(label, provider.profile, accounts)
    : null;

  return (
    <section>
      <div className="flex items-end gap-4 pb-2.5">
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-2 text-[13px] font-semibold text-content">
            <ProviderLogo provider={provider.catalogId} name={provider.label} className="size-4" />
            {signInTitle(provider)}
          </h2>
          <p className="mt-1 text-[12px] leading-relaxed text-content/65">
            {offered
              ? rollup.subtitle
              : "Signed in with Ante in a terminal. This version can only sign out. Check the account status below."}
          </p>
        </div>
        {offered ? (
          <SmallButton disabled={busy} onClick={() => setAdding((v) => !v)}>
            Add {provider.label} account
          </SmallButton>
        ) : null}
      </div>
      <div className="overflow-hidden rounded-xl border border-content/10 bg-content/3">
        {adding ? (
          <div className="flex flex-col gap-2 border-b border-content/5 px-4 py-3.5">
            <label
              className="text-[12px] text-content/65"
              htmlFor={`label-${provider.profile}`}
            >
              Account label
            </label>
            <div className="flex gap-2">
              <input
                id={`label-${provider.profile}`}
                className={inputClass}
                placeholder="work or personal"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
              <SmallButton
                disabled={!label || problem != null || busy}
                onClick={() => {
                  onSignIn(`${provider.profile}/${label.trim()}`);
                  setAdding(false);
                  setLabel("");
                }}
              >
                Sign in
              </SmallButton>
            </div>
            {problem ? (
              <p className="text-[11px] text-content/65">{problem}</p>
            ) : null}
          </div>
        ) : null}
        {mine.length === 0 && !adding ? (
          <p className="px-4 py-3.5 text-[12px] text-content/65">
            No sign-ins yet.{" "}
            <button
              type="button"
              className="underline disabled:opacity-40"
              disabled={busy}
              onClick={() => onSignIn(provider.profile)}
            >
              Sign in to {provider.label}
            </button>
          </p>
        ) : null}
        {mine.map((account) => (
          <div
            key={account.reference}
            className="flex items-start gap-6 border-b border-content/5 px-4 py-3.5 last:border-b-0"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-[13px] font-medium text-content">
                {account.label || "Automatic"}
                {accountAvailability(account, provider, hasModels) === "ready" ? (
                  <Pill>Ready</Pill>
                ) : account.usedBy.includes(provider.catalogId) ? <Pill>Assigned</Pill> : null}
              </div>
              <p className="mt-1 text-[12px] leading-relaxed text-content/65">
                {accountStateLabel(account.state)}
                {accountAvailability(account, provider, hasModels) === "assigned" ? " · No models available" : null}
                {accountAvailability(account, provider, hasModels) === "elsewhere" ? " · Assigned to another provider" : null}
              </p>
              {isSavedNotUsed(account) ? (
                <p className="mt-1 text-[12px] leading-relaxed text-content/65">
                  Signed in, but no provider uses this account
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {offered && hasModels && isSavedNotUsed(account) ? (
                <SmallButton
                  disabled={busy}
                  onClick={() => onUseWith(provider, account)}
                >
                  Use with {provider.label}
                </SmallButton>
              ) : null}
              {offered && account.state !== "saved" ? (
                <SmallButton
                  disabled={busy}
                  onClick={() => onSignIn(account.name)}
                >
                  Reconnect{account.label ? ` ${account.label}` : ""}
                </SmallButton>
              ) : null}
              {confirmLogout === account.reference ? (
                <>
                  <SmallButton
                    disabled={busy}
                    onClick={() => onSignOut(account)}
                  >
                    Confirm sign out
                  </SmallButton>
                  <SmallButton onClick={() => onConfirmLogout(null)}>
                    Keep
                  </SmallButton>
                </>
              ) : (
                <SmallButton
                  disabled={busy}
                  onClick={() => onConfirmLogout(account.reference)}
                >
                  Sign out
                </SmallButton>
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Which model a new Ante chat starts on when it names none. */
function DefaultModelSection() {
  const { snapshot, auth } = useAnteAuth();
  const [saved, setSaved] = useState<{ provider: string | null; model: string | null } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const load = () =>
    anteDefaultModelGet()
      .then((value) => {
        setSaved(value);
        setFailed(null);
      })
      .catch((e: unknown) => setFailed(e instanceof Error ? e.message : String(e)));
  useEffect(() => {
    void load();
  }, [snapshot.loaded]);
  const options = defaultModelOptions(snapshot.providers, snapshot.credentials, saved ?? undefined);
  const value =
    saved?.provider && saved.model ? encodeDefaultModel(saved.provider, saved.model) : "";
  const current = options.find((o) => o.value === value);
  return (
    <section data-setting-id="ante-default-model">
      <h2 className="pb-2 text-[13px] font-semibold text-content">Default model for new chats</h2>
      <div className="flex items-center gap-3 rounded-xl border border-content/10 bg-content/3 px-4 py-3.5">
        <span className="text-content/70">
          {current ? (
            <ProviderLogo provider={current.provider} name={current.providerName} className="size-4" />
          ) : (
            <ProviderLogo provider="ante" name="Ante" className="size-4" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <SearchableSelect
            label="Default model"
            value={value}
            disabled={saved === null || auth.active != null}
            searchPlaceholder="Search models…"
            options={[
              { value: "", label: "Ante's own default" },
              ...options.map((o) => ({
                value: o.value,
                label: `${o.modelName} · ${o.providerName}`,
                keywords: `${o.model} ${o.provider}`,
              })),
            ]}
            onChange={(next) => {
              const choice = decodeDefaultModel(next);
              const option = options.find((o) => o.value === next);
              void setAnteDefaultModel(
                choice
                  ? { ...choice, label: option ? `${option.modelName} (${option.providerName})` : choice.model }
                  : null,
              ).then((ok) => {
                if (ok) void load();
              });
            }}
          />
        </div>
      </div>
      {failed ? (
        <div className="mt-1.5">
          <AccountAlert source="model" error={failed}>
            <button type="button" className="underline" onClick={() => void load()}>Retry</button>
          </AccountAlert>
        </div>
      ) : options.length === 0 && snapshot.loaded ? (
        <p className="mt-1.5 text-[12px] text-content/65">
          Connect a provider below to choose from its models.
        </p>
      ) : null}
    </section>
  );
}

/** An API key for one provider, saved with `ante auth add`; an optional label keeps a second key apart. */
function ApiKeyForm({
  provider,
  busy,
  cwd,
  onDone,
}: {
  provider: MoreProvider;
  busy: boolean;
  cwd: string;
  onDone: () => void;
}) {
  const [key, setKey] = useState("");
  const [label, setLabel] = useState("");
  const name = label.trim() ? `${provider.secretName}/${label.trim()}` : provider.secretName!;
  const now = useRef({ name, key });
  now.current = { name, key };
  const problem = key || label ? anteKeyProblem(name, key || "x") : null;
  return (
    <form
      className="mt-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !key.trim() || problem) return;
        // Refused, the key is still here to correct.
        // Changed while it was being saved, it is something else, and stays.
        void addAnteKey(name, key, cwd).then((saved) => saved && now.current.name === name && now.current.key === key && onDone());
      }}
    >
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <input
            type="password"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            aria-label={`${provider.title} API key`}
            placeholder="Paste API key"
            className={inputClass}
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
        </div>
        <div className="w-36 shrink-0">
          <input
            aria-label={`${provider.title} key label`}
            placeholder="Label (optional)"
            className={inputClass}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>
        <SmallButton type="submit" disabled={busy || !key.trim() || problem != null}>
          Save
        </SmallButton>
        <SmallButton type="button" onClick={onDone}>
          Cancel
        </SmallButton>
      </div>
      {problem ? <p className="mt-1.5 text-[11px] text-content/65">{problem}</p> : null}
    </form>
  );
}
