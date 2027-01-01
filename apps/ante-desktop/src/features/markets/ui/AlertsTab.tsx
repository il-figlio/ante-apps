import { askFirst } from "../../../platform/tauri/askFirst";
import { keptDraft, useKeptDraft } from "../../../shared/lib/keptDraft";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ALERTS_CHANGED_EVENT,
  ALERT_KINDS,
  KIND_LABELS,
  KIND_UNITS,
  describeRule,
  draftOf,
  emptyDraft,
  loadAlerts,
  newAlertId,
  ruleFromDraft,
  ruleState,
  changeAlerts,
  setAlertsPaused,
  setAlertsBackground,
  alertsBackgroundStatus,
  backgroundStatusText,
  type AlertsBackgroundStatus,
  testAlerts,
  type AlertChange,
  type AlertDraft,
  type AlertKind,
  type AlertRule,
  type RuleReport,
} from "../model/marketsAlerts";
import { coinLabel } from "../model/tickers";
import { TickerName, Unavailable } from "./widgets";

/** `describeRule` already shows the market by its asset (`TSLA`), never a `dex:` prefix. */
const ruleLabel = (rule: AlertRule): string => describeRule(rule);

const BUTTON =
  "rounded-md border border-stroke px-2 py-1 text-[11px] hover:bg-content/5 disabled:opacity-50";
const INPUT =
  "rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] outline-none focus:border-content/40";

const OUTCOME_LABELS: Record<RuleReport["outcome"], string> = {
  disabled: "off",
  unavailable: "unavailable",
  fired: "fired",
  armed: "not met",
  waiting: "still past threshold",
  rearmed: "re-armed",
};

function formatWhen(at: number | null): string {
  return at === null ? "never" : new Date(at).toLocaleString();
}

type Props = {
  /** Prefills a new rule's market. */
  defaultCoin?: string | null;
  /** An address a clicked notification asked to show. */
  focusAddress?: string | null;
  /** Opens a new rule for `defaultCoin` once the rules load ("Add alert…" on a market). */
  startDraft?: boolean;
};

/** Counts the forms that were opened, so that a save knows whether its own is still there, also after the view was closed. */
let forms = 0;

export function AlertsTab({ defaultCoin = null, focusAddress = null, startDraft = false }: Props) {
  const [rules, setRules] = useState<AlertRule[] | null>(null);
  const [paused, setPaused] = useState(false);
  const [background, setBackground] = useState(false);
  const [bgStatus, setBgStatus] = useState<AlertsBackgroundStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Another tab or view closes this one.
  const [draft, setDraft] = useKeptDraft<AlertDraft | null>("market-alert", null);
  const [editing, setEditing] = useKeptDraft<string | null>("market-alert-id", null);
  const [busy, setBusy] = useState(false);
  const [reports, setReports] = useState<Map<string, RuleReport> | null>(null);
  const [testedAt, setTestedAt] = useState<number | null>(null);

  const reload = useCallback(() => {
    void loadAlerts().then(
      (file) => {
        setRules(file.rules);
        setPaused(file.alertsPaused);
        setBackground(file.backgroundEnabled);
        setLoadError(null);
        void alertsBackgroundStatus().then(setBgStatus);
      },
      (e: Error) => setLoadError(e.message),
    );
  }, []);
  useEffect(() => {
    reload();
    const unlisten = listen(ALERTS_CHANGED_EVENT, reload).catch(() => () => {});
    return () => void unlisten.then((stop) => stop());
  }, [reload]);
  const drafted = useRef(false);
  useEffect(() => {
    if (!startDraft || drafted.current || !rules) return;
    drafted.current = true;
    setDraft((written) => written ?? emptyDraft(defaultCoin ?? ""));
  }, [startDraft, rules, defaultCoin, setDraft]);

  const persist = async (change: AlertChange) => {
    setBusy(true);
    setError(null);
    try {
      const file = await changeAlerts(change);
      setRules(file.rules);
      setPaused(file.alertsPaused);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (!draft) return;
    const id = editing ?? newAlertId();
    const form = forms;
    const built = ruleFromDraft(draft, id);
    if ("error" in built) {
      setError(built.error);
      return;
    }
    if (await persist({ kind: editing ? "edit" : "add", rule: built.rule })) {
      // What was changed meanwhile is a change to the alert that was just saved, and not another one.
      // A form that was opened since is about something else.
      if (form !== forms) return;
      const now = keptDraft<AlertDraft | null>("market-alert");
      const changed = !!now && now !== draft;
      if (!changed) setDraft(null);
      setEditing(changed ? id : null);
    }
  };

  const togglePaused = async () => {
    setBusy(true);
    setError(null);
    try {
      const file = await setAlertsPaused(!paused);
      setRules(file.rules);
      setPaused(file.alertsPaused);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggleBackground = async () => {
    setBusy(true);
    setError(null);
    try {
      const file = await setAlertsBackground(!background);
      setBackground(file.backgroundEnabled);
      setBgStatus(await alertsBackgroundStatus());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const runTest = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await testAlerts();
      setReports(new Map(result.map((report) => [report.id, report])));
      setTestedAt(Date.now());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      reload();
    }
  };

  if (loadError) {
    return (
      <div className="max-w-xl p-4">
        <Unavailable message={loadError} onRetry={reload} />
      </div>
    );
  }
  if (!rules) return <div className="p-4 text-[12px] text-content/50">Loading alerts…</div>;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-4" data-markets-alerts>
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-[12px] text-content/55">
          Checked every 5 minutes, even with the window closed. Each alert notifies once
          when its condition is met and re-arms after it clears. A failed check never
          fires or re-arms.
        </p>
        <button
          type="button"
          className={BUTTON}
          disabled={busy || draft !== null}
          onClick={() => {
            forms += 1;
            setEditing(null);
            setError(null);
            setDraft(emptyDraft(defaultCoin ?? ""));
          }}
        >
          Add alert
        </button>
        <button
          type="button"
          className={BUTTON}
          disabled={busy || rules.length === 0}
          onClick={() => void togglePaused()}
        >
          {paused ? "Resume alerts" : "Pause alerts"}
        </button>
        <button
          type="button"
          className={BUTTON}
          disabled={busy || rules.length === 0 || paused}
          onClick={() => void runTest()}
        >
          {busy ? "Checking…" : "Test alerts now"}
        </button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-[12px]" data-alerts-background>
        <button
          type="button"
          className={BUTTON}
          aria-pressed={background}
          disabled={busy}
          onClick={() => void toggleBackground()}
        >
          {background ? "Stop background checks" : "Check in the background"}
        </button>
        <span role="status" className="opacity-70">
          {backgroundStatusText(bgStatus, background)}
        </span>
      </div>
      {paused ? (
        <div role="status" className="mt-3 text-[12px] text-[#E4B639] [html.theme-light_&]:text-[#A87508]" data-alerts-paused>
          Alerts are paused. No alert is checked or notifies until you resume them.
        </div>
      ) : null}
      {error ? (
        <div role="alert" className="mt-3 text-[12px] text-[#E7484E] [html.theme-light_&]:text-[#C8323A]">
          {error}
        </div>
      ) : null}
      {draft ? (
        <AlertForm
          draft={draft}
          editing={editing !== null}
          busy={busy}
          onChange={setDraft}
          onCancel={() => {
            setDraft(null);
            forms += 1;
            setEditing(null);
            setError(null);
          }}
          onSubmit={() => void submit()}
        />
      ) : null}
      {testedAt !== null ? (
        <p className="mt-3 text-[11px] text-content/45">
          Tested {new Date(testedAt).toLocaleTimeString()}.
        </p>
      ) : null}
      {rules.length === 0 && !draft ? (
        <p className="mt-6 text-[12px] text-content/45">
          No alerts yet. Add one for a price, a 24h move, funding, or how close a public
          address is to liquidation.
        </p>
      ) : (
        <ul className="mt-3 divide-y divide-stroke rounded-lg border border-stroke">
          {rules.map((rule) => {
            const report = reports?.get(rule.id);
            const focused = focusAddress !== null && rule.address === focusAddress;
            return (
              <li
                key={rule.id}
                data-alert-id={rule.id}
                className={`flex flex-wrap items-center gap-3 px-3 py-2 text-[12px] ${focused ? "bg-accent/10" : ""}`}
              >
                <input
                  type="checkbox"
                  aria-label={`Enable ${ruleLabel(rule)}`}
                  checked={rule.enabled}
                  disabled={busy}
                  onChange={(event) =>
                    void persist({ kind: "enable", id: rule.id, enabled: event.target.checked })
                  }
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-content">{ruleLabel(rule)}</div>
                  <div className="text-[11px] text-content/45">
                    {ruleState(rule)} · last fired {formatWhen(rule.lastFiredAt)}
                    {report ? ` · test: ${OUTCOME_LABELS[report.outcome]}` : ""}
                  </div>
                  {rule.lastError ? (
                    <div className="truncate text-[11px] text-[#E4B639] [html.theme-light_&]:text-[#A87508]" title={rule.lastError}>
                      {rule.lastError}
                    </div>
                  ) : null}
                </div>
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy || draft !== null}
                  onClick={() => {
                    forms += 1;
                    setEditing(rule.id);
                    setError(null);
                    setDraft(draftOf(rule));
                  }}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  aria-label={`Delete ${ruleLabel(rule)}`}
                  onClick={() => void askFirst(`Delete the alert “${ruleLabel(rule)}”? This can’t be undone.`).then((yes) => yes && persist({ kind: "remove", id: rule.id }))}
                >
                  Delete
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function AlertForm({
  draft,
  editing,
  busy,
  onChange,
  onCancel,
  onSubmit,
}: {
  draft: AlertDraft;
  editing: boolean;
  busy: boolean;
  onChange: (draft: AlertDraft) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const liq = draft.kind === "liqDistance";
  return (
    <form
      aria-label={editing ? "Edit alert" : "New alert"}
      className="mt-3 flex flex-wrap items-end gap-2 rounded-lg border border-stroke p-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <label className="flex flex-col gap-1 text-[11px] text-content/55">
        Condition
        <select
          className={INPUT}
          value={draft.kind}
          onChange={(event) => onChange({ ...draft, kind: event.target.value as AlertKind })}
        >
          {ALERT_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {KIND_LABELS[kind]}
            </option>
          ))}
        </select>
      </label>
      {liq ? (
        <label className="flex flex-col gap-1 text-[11px] text-content/55">
          Public address
          <input
            className={`${INPUT} w-[24rem] max-w-full font-mono`}
            value={draft.address}
            placeholder="0x…"
            spellCheck={false}
            onChange={(event) => onChange({ ...draft, address: event.target.value })}
          />
        </label>
      ) : null}
      <label className="flex flex-col gap-1 text-[11px] text-content/55">
        {liq ? "Market (optional)" : "Market"}
        <input
          className={`${INPUT} w-28`}
          value={draft.coin}
          placeholder={liq ? "any" : "BTC"}
          spellCheck={false}
          onChange={(event) => onChange({ ...draft, coin: event.target.value })}
        />
        {draft.coin.trim() && coinLabel(draft.coin.trim()) !== draft.coin.trim() ? (
          <TickerName coin={draft.coin.trim()} className="text-[11px] text-content/55" />
        ) : null}
      </label>
      <label className="flex flex-col gap-1 text-[11px] text-content/55">
        Threshold ({KIND_UNITS[draft.kind]})
        <input
          className={`${INPUT} w-28`}
          inputMode="decimal"
          value={draft.threshold}
          onChange={(event) => onChange({ ...draft, threshold: event.target.value })}
        />
      </label>
      <div className="flex gap-2">
        <button type="submit" className={BUTTON} disabled={busy}>
          {editing ? "Save" : "Add"}
        </button>
        <button type="button" className={BUTTON} onClick={onCancel}>
          Cancel
        </button>
      </div>
      {liq ? (
        <p className="w-full text-[11px] text-content/45">
          Reads the address's public positions from Hyperliquid (read-only, no keys). Fires
          when any listed position — or the chosen market's — is within the threshold of its
          liquidation price.
        </p>
      ) : null}
    </form>
  );
}
