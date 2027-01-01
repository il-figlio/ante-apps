import { accountSignInBuilt, mayAnteSignIn } from "../../../shared/lib/accountSignIn";
import { useRef, useState } from "react";
import { ChevronRight } from "../../../shared/ui/icons";
import {
  validateAccountLabel,
  toAnteAccounts,
} from "../connections/anteAccounts";
import { expiredRows, type AccountAction, type AccountRow } from "../connections/anteAccountsView";
import {
  dismissAnteAuthMessage,
  refreshAnteAccounts,
  signInAnte,
  signOutAnte,
  useAnteAccountWith,
} from "../connections/anteAuthController";
import { openAnteAccountsSettings } from "../anteEvents";
import { AccountAlert } from "./AccountAlert";
import { AnteAuthRunBanner } from "./AnteAuthRunBanner";
import { inputClass, SmallButton } from "./primitives";
import { useAnteAuth } from "./useAnteAuth";

function useAccountActions(cwd: string, onNavigate: () => void) {
  const { snapshot } = useAnteAuth();
  const [adding, setAdding] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const busyAdd = () => {
    setAdding(null);
    setLabel("");
  };
  const labelNow = useRef(label);
  labelNow.current = label;
  /** The form closes, unless another label was typed in it during the sign-in. */
  const added = (profile: string, name: string) =>
    setAdding((current) => (current === profile && `${profile}/${labelNow.current.trim()}` === name ? null : current));
  const run = (row: AccountRow, action: AccountAction) => {
    switch (action.kind) {
      case "signin":
      case "reconnect":
        void signInAnte(action.name, cwd);
        return;
      case "use": {
        const account = toAnteAccounts(snapshot.credentials).find(
          (a) => a.name === action.name,
        );
        if (account)
          void useAnteAccountWith(action.catalogId, row.title, account.reference);
        return;
      }
      case "add":
        setAdding(adding === action.profile ? null : action.profile);
        setLabel("");
    }
  };
  return { adding, label, setLabel, run, busyAdd, added, onNavigate, snapshot };
}

/**
 * The picker's Accounts section: per-provider state with inline Sign in /
 * Reconnect / Add account, "More providers…" and "Manage accounts…".
 */
export function AnteAccountsPanel({
  cwd,
  withModels,
  defaultOpen,
  onNavigate,
}: {
  cwd: string;
  /** Leave room for search and the model list in a short popover. */
  withModels?: boolean;
  /** Start expanded (something needs attention). */
  defaultOpen?: boolean;
  /** Called before leaving the picker for Settings. */
  onNavigate: () => void;
}) {
  const { snapshot, view, auth } = useAnteAuth();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? defaultOpen ?? false;
  // Without account sign-in an API key is the main way in, so those providers show from the start.
  const [more, setMore] = useState(!accountSignInBuilt());
  const ctl = useAccountActions(cwd, onNavigate);
  const busy = auth.active != null;
  const needsReconnect = expiredRows(view).length;
  const ready = view.readyCount ? `${view.readyCount} ready` : "None ready";

  return (
    <section
      aria-label="Accounts"
      data-ante-accounts
      className={`flex min-h-0 min-w-0 shrink-0 flex-col border-t border-stroke [overflow-wrap:anywhere] ${withModels ? "max-h-[60%]" : ""}`}
    >
      <button
        type="button"
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setUserOpen(!open)}
        className="flex w-full shrink-0 flex-wrap items-center gap-1.5 px-3 py-2 text-left text-[11px] text-content/55 hover:text-content"
      >
        <ChevronRight
          className={`size-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
          strokeWidth={2}
        />
        <span className="font-medium uppercase tracking-wide text-content/40">
          Accounts
        </span>
        {snapshot.loaded || snapshot.error ? (
          <span
            className={`whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] ${
              needsReconnect > 0
                ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                : "bg-content/10 text-content/55"
            }`}
          >
            {snapshot.error ? "Status unavailable" : needsReconnect > 0
              ? `${ready} · ${needsReconnect} expired`
              : ready}
          </span>
        ) : null}
      </button>
      {open || auth.active ? (
        <div className="flex max-h-56 min-h-0 min-w-0 flex-col gap-1.5 overflow-y-auto overscroll-contain px-3 pb-1">
          {auth.active ? <AnteAuthRunBanner active={auth.active} compact /> : null}
          {auth.error ? (
            <AccountAlert compact error={auth.error}>
              <button type="button" className="underline" onClick={dismissAnteAuthMessage}>
                Dismiss
              </button>
            </AccountAlert>
          ) : null}
          {auth.notice ? (
            <p role="status" className="text-[11px] text-content/70">
              {auth.notice}
            </p>
          ) : null}
          {snapshot.error ? <AccountAlert compact source="accounts" error={snapshot.error} /> : null}
          {open ? view.otherReady.map((provider) => (
            <div key={provider.id} className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 text-[12px]">
              <span className="text-content">{provider.title}</span>
              <span className="shrink-0 text-[11px] text-content/60">{provider.method} · Ready</span>
            </div>
          )) : null}
          {open
            ? view.rows.map((row) => (
                <AccountRowView
                  key={row.profile}
                  row={row}
                  busy={busy}
                  adding={ctl.adding === row.profile}
                  label={ctl.label}
                  onLabel={ctl.setLabel}
                  onAction={(action) => ctl.run(row, action)}
                  onCancelAdd={ctl.busyAdd}
                  onSubmitAdd={(name) => {
                    void signInAnte(name, cwd).then((done) => done && ctl.added(row.profile, name));
                  }}
                  cwd={cwd}
                />
              ))
            : null}
          {open && view.more.length > 0 ? (
            <div className="flex flex-col gap-1">
              <button
                type="button"
                aria-expanded={more}
                onClick={() => setMore((v) => !v)}
                className="w-fit rounded-sm text-[11px] text-content/55 underline-offset-2 hover:text-content hover:underline focus-visible:text-content focus-visible:outline-2 focus-visible:outline-accent"
              >
                {more ? "Hide other providers" : "More providers…"}
              </button>
              {more
                ? view.more.map((provider) => (
                    <div key={provider.id} className="flex items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="text-[12px] text-content">
                          {provider.title}
                        </div>
                        <div className="text-[11px] text-content/55">
                          {provider.kind === "apikey"
                            ? "Needs an API key"
                            : "Not connected"}
                        </div>
                      </div>
                      <SmallButton
                        className="shrink-0 whitespace-nowrap"
                        disabled={busy}
                        onClick={() => {
                          if (provider.kind === "oauth" && provider.profile) {
                            void signInAnte(provider.profile, cwd);
                          } else {
                            ctl.onNavigate();
                            openAnteAccountsSettings(provider.id);
                          }
                        }}
                      >
                        {provider.kind === "oauth" ? "Sign in" : provider.secretName ? "Add key" : "Set up"}
                      </SmallButton>
                    </div>
                  ))
                : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {open ? (
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 pb-2 pt-1">
          <button
            type="button"
            className="rounded-sm text-[11px] text-content/55 underline-offset-2 hover:text-content hover:underline focus-visible:text-content focus-visible:outline-2 focus-visible:outline-accent"
            onClick={() => {
              ctl.onNavigate();
              openAnteAccountsSettings();
            }}
          >
            Manage accounts…
          </button>
          <button
            type="button"
            disabled={snapshot.loading || busy}
            className="rounded-sm text-[11px] text-content/45 underline-offset-2 hover:text-content hover:underline focus-visible:text-content focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40"
            onClick={() => void refreshAnteAccounts()}
          >
            {snapshot.loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      ) : null}
    </section>
  );
}

function AccountRowView({
  row,
  busy,
  adding,
  label,
  onLabel,
  onAction,
  onCancelAdd,
  onSubmitAdd,
  cwd,
}: {
  row: AccountRow;
  busy: boolean;
  adding: boolean;
  label: string;
  onLabel: (value: string) => void;
  onAction: (action: AccountAction) => void;
  onCancelAdd: () => void;
  onSubmitAdd: (name: string) => void;
  cwd: string;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  return (
    <div role="group" aria-label={row.title} className="flex min-w-0 shrink-0 flex-col gap-0.5">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 text-[12px] font-medium leading-4 text-content">{row.title}</span>
        {row.menu.length > 0 ? (
          <SmallButton
            className="shrink-0 whitespace-nowrap px-2"
            aria-label={`More actions for ${row.title}`}
            aria-expanded={menuOpen}
            onClick={() => {
              setMenuOpen((v) => !v);
              setConfirm(null);
            }}
          >
            …
          </SmallButton>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className={`min-w-0 flex-auto text-[11px] leading-4 ${row.status === "expired" ? "text-amber-700 dark:text-amber-300" : "text-content/60"}`}>
          {row.summary}
        </span>
        {row.primary ? (
          <SmallButton
            className="max-w-full whitespace-normal leading-4"
            disabled={busy}
            title={row.primary.text}
            aria-label={row.primary.kind === "signin" ? `Sign in to ${row.title}` : row.primary.text}
            onClick={() => onAction(row.primary!)}
          >
            {row.primary.kind === "use" ? `Use ${row.primary.name.split("/")[1] || "account"}` : row.primary.text}
          </SmallButton>
        ) : null}
      </div>
      {menuOpen ? (
        <div
          role="menu"
          className="flex flex-col rounded-lg border border-content/10 bg-content/3 py-1"
        >
          {row.menu.map((action) => {
            const key = `${action.kind}:${"name" in action ? action.name : action.profile}`;
            const confirming = action.kind === "signout" && confirm === key;
            return (
              <button
                key={key}
                type="button"
                role="menuitem"
                disabled={busy}
                title={action.text}
                onClick={() => {
                  if (action.kind === "signout" && !confirming) {
                    setConfirm(key);
                    return;
                  }
                  setMenuOpen(false);
                  setConfirm(null);
                  if (action.kind === "signout") {
                    void signOutAnte(action.name, action.reference, cwd);
                  } else onAction(action);
                }}
                className="min-w-0 whitespace-normal px-2.5 py-1 text-left text-[11px] text-content/80 hover:bg-content/8 disabled:opacity-40"
              >
                {confirming ? `Confirm: ${action.text}` : action.text}
              </button>
            );
          })}
        </div>
      ) : null}
      {adding ? (
        <AddAccountForm
          profile={row.profile}
          label={label}
          onLabel={onLabel}
          busy={busy}
          onCancel={onCancelAdd}
          onSubmit={onSubmitAdd}
        />
      ) : null}
    </div>
  );
}

function AddAccountForm({
  profile,
  label,
  onLabel,
  busy,
  onCancel,
  onSubmit,
}: {
  profile: string;
  label: string;
  onLabel: (value: string) => void;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (name: string) => void;
}) {
  const { snapshot } = useAnteAuth();
  const problem = label
    ? validateAccountLabel(label, profile, toAnteAccounts(snapshot.credentials))
    : null;
  const ok = label !== "" && problem == null && !busy;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-1.5">
        <input
          autoFocus
          className={`${inputClass} min-w-0 flex-1`}
          aria-label="Account label"
          placeholder="work or personal"
          value={label}
          onChange={(e) => onLabel(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter" && ok) onSubmit(`${profile}/${label.trim()}`);
            if (e.key === "Escape") onCancel();
          }}
        />
        <SmallButton
          className="shrink-0 whitespace-nowrap"
          disabled={!ok}
          onClick={() => onSubmit(`${profile}/${label.trim()}`)}
        >
          Sign in
        </SmallButton>
        <SmallButton
          className="shrink-0 px-2"
          aria-label="Cancel"
          onClick={onCancel}
        >
          ×
        </SmallButton>
      </div>
      {problem ? <p className="text-[11px] text-content/60">{problem}</p> : null}
    </div>
  );
}

/**
 * Shown in place of the model list when Ante has no valid credential at all.
 */
export function AnteFirstRun({
  cwd,
  onNavigate,
}: {
  cwd: string;
  onNavigate: () => void;
}) {
  const { view, auth } = useAnteAuth();
  const busy = auth.active != null;
  const accounts = accountSignInBuilt();
  const openSettings = () => {
    onNavigate();
    openAnteAccountsSettings();
  };
  return (
    <div className="flex min-w-0 flex-col gap-3 px-3 py-4 [overflow-wrap:anywhere]" data-ante-first-run>
      <div>
        <div className="text-[13px] font-medium text-content">
          Provider accounts
        </div>
        <p className="mt-1 text-[12px] leading-relaxed text-content/55">
          {accounts
            ? "Sign in or add an API key for hosted models."
            : "Add an API key or sign in to Antix."}
        </p>
      </div>
      {auth.active ? <AnteAuthRunBanner active={auth.active} compact /> : null}
      {auth.error ? <AccountAlert compact error={auth.error} /> : null}
      <div className="flex flex-wrap gap-2">
        {accounts ? null : <SmallButton onClick={openSettings}>Add an API key</SmallButton>}
        {view.rows.filter((row) => mayAnteSignIn(row.profile)).flatMap((row) => {
          const actions = [row.primary, ...row.menu].filter(
            (action) => action?.kind === "signin" || action?.kind === "reconnect",
          );
          return actions.map((action) => (
            <SmallButton
              key={action.name}
              disabled={busy}
              onClick={() => void signInAnte(action.name, cwd)}
            >
              {action.kind === "reconnect" ? "Reconnect" : "Sign in to"} {row.title}
              {action.name.includes("/") ? ` · ${action.name.slice(action.name.indexOf("/") + 1)}` : ""}
            </SmallButton>
          ));
        })}
      </div>
      {accounts ? (
        <button
          type="button"
          className="w-fit text-[11px] text-content/55 underline-offset-2 hover:text-content hover:underline"
          onClick={openSettings}
        >
          More providers and API keys…
        </button>
      ) : null}
    </div>
  );
}
