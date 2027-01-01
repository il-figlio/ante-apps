import { askFirst } from "../../../platform/tauri/askFirst";
import { useCallback, useEffect, useRef, useState } from "react";
import { keepDraft, keptDraft, useKeptDraft } from "../../../shared/lib/keptDraft";
import { Plus } from "../../../shared/ui/icons";
import { describeToolError, type SignalsResult, type Simulation, type StrategySummary } from "../model/marketsFeeds";
import { getStrategy, listStrategies, loadSignals, runSimulation, saveStrategy } from "../model/marketsBridge";
import {
  DEFAULT_GRID,
  GRID_FIELDS,
  SIMULATION_HOURS,
  signalLevels,
  strategyContextPrompt,
  stripDexPrefixes,
  validateGridParams,
  type GridParams,
} from "../model/strategies";
import { formatPercent, formatPrice } from "../model/marketsFormat";
import { coinLabel } from "../model/tickers";
import { Loading, Panel, TickerName, Unavailable, signClass } from "./widgets";

const BUTTON =
  "rounded-md border border-content/15 px-2.5 py-1 text-[12px] text-content/80 hover:border-content/30 hover:bg-content/10 disabled:cursor-default disabled:opacity-40";
const FILLED =
  "rounded-md bg-content px-3 py-1 text-[12px] font-medium text-background-base hover:bg-content/80 disabled:opacity-40";

type Remote<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; data: T }
  | { status: "unavailable"; error: string };

type Written = { name: string; notes: string; params: GridParams };
/** What was changed, and the version it was changed from. */
type Edited = Written & { from: Written };
const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** The person's changes on top of the version that is saved now, and what someone else changed too. */
function overLatest({ from, ...mine }: Edited, latest: Written): { written: Written; conflicts: string[] } {
  const written: Written = { ...latest, params: { ...latest.params } };
  const conflicts: string[] = [];
  const take = <T extends object>(into: T, base: T, own: T, now: T, key: keyof T, label: string) => {
    if (equal(own[key], base[key])) return;
    if (!equal(now[key], base[key]) && !equal(now[key], own[key])) conflicts.push(label);
    into[key] = own[key];
  };
  take(written, from, mine, latest, "name", "name");
  take(written, from, mine, latest, "notes", "notes");
  for (const key of Object.keys({ ...from.params, ...mine.params }) as (keyof GridParams)[])
    take(written.params, from.params, mine.params, latest.params, key, key);
  return { written, conflicts };
}
const BLANK: Written = { name: "", notes: "", params: DEFAULT_GRID };
const strategyKey = (id: string | null) => `strategy:${id ?? "new"}`;

export function StrategiesTab({ onAskAgent }: { onAskAgent: (prompt: string) => void }) {
  const [list, setList] = useState<Remote<StrategySummary[]>>({ status: "loading" });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(BLANK);
  // What was changed and not saved is kept for each strategy when another is opened.
  const [edited, setEdited] = useKeptDraft<Edited | null>(strategyKey(editingId), null);
  const { name, notes, params } = edited ?? loaded;
  const change = (part: Partial<Written>) => setEdited((current) => ({ ...(current ?? { ...loaded, from: loaded }), ...part }));
  /** Changed elsewhere since: what it is now, until the person chooses. */
  const [theirs, setTheirs] = useState<{ id: string; now: Written; conflicts: string[] } | null>(null);
  const setName = (name: string) => change({ name });
  const setNotes = (notes: string) => change({ notes });
  const setParams = (params: GridParams) => change({ params });
  /** Counts what was opened: an answer that comes after another click is not shown. */
  const opened = useRef(0);
  const [signals, setSignals] = useState<Remote<SignalsResult>>({ status: "idle" });
  const [simulation, setSimulation] = useState<Remote<Simulation>>({ status: "idle" });
  const [hours, setHours] = useState<number>(48);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setList({ status: "loading" });
    try {
      setList({ status: "ready", data: await listStrategies() });
    } catch (error) {
      setList({ status: "unavailable", error: describeToolError(error) });
    }
  }, []);
  useEffect(() => void refresh(), [refresh]);

  const errors = validateGridParams(params);
  const valid = Object.keys(errors).length === 0;
  const reset = () => {
    setSignals({ status: "idle" });
    setSimulation({ status: "idle" });
    setMessage(null);
    setTheirs(null);
  };

  const open = async (id: string) => {
    reset();
    const turn = ++opened.current;
    try {
      const { name, notes, params, ...strategy } = await getStrategy(id);
      if (turn !== opened.current) return;
      setEditingId(strategy.id);
      setLoaded({ name, notes, params });
    } catch (error) {
      setMessage(describeToolError(error));
    }
  };

  const save = async () => {
    if (!valid || !name.trim()) return;
    setBusy(true);
    const turn = opened.current;
    const key = strategyKey(editingId);
    try {
      let written: Written = { name, notes, params };
      if (editingId !== null && edited) {
        const { id: _, ...now } = await getStrategy(editingId);
        const over = overLatest(edited, now);
        if (over.conflicts.length > 0) {
          if (turn === opened.current) setTheirs({ id: editingId, now, conflicts: over.conflicts });
          return;
        }
        written = over.written;
      }
      const id = await saveStrategy({ id: editingId ?? undefined, ...written, overwrite: editingId !== null });
      // What was typed meanwhile stays as a change to it.
      const now = keptDraft<Edited>(key);
      keepDraft(key, undefined);
      if (now && now !== edited) keepDraft(strategyKey(id), { ...now, from: written });
      if (turn === opened.current) {
        setEditingId(id);
        setLoaded(written);
        setTheirs(null);
        setMessage("Saved.");
      }
      void refresh();
    } catch (error) {
      setMessage(describeToolError(error));
    } finally {
      setBusy(false);
    }
  };

  const observe = async () => {
    if (!valid) return;
    setSignals({ status: "loading" });
    try {
      setSignals({ status: "ready", data: await loadSignals(params.market, signalLevels(params.levels)) });
    } catch (error) {
      setSignals({ status: "unavailable", error: describeToolError(error) });
    }
  };

  const simulate = async () => {
    if (!valid) return;
    setSimulation({ status: "loading" });
    try {
      setSimulation({ status: "ready", data: await runSimulation(params, hours) });
    } catch (error) {
      setSimulation({ status: "unavailable", error: describeToolError(error) });
    }
  };

  const ask = () =>
    onAskAgent(
      strategyContextPrompt({
        name,
        params,
        signals: signals.status === "ready" ? signals.data : null,
        simulation: simulation.status === "ready" ? simulation.data : null,
      }),
    );

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-56 shrink-0 flex-col gap-1 border-r border-stroke p-3">
        <button
          type="button"
          className={`${BUTTON} inline-flex items-center justify-center gap-1.5`}
          onClick={() => {
            reset();
            opened.current++;
            setEditingId(null);
            setLoaded(BLANK);
          }}
        >
          <Plus className="size-3.5" strokeWidth={1.75} /> New strategy
        </button>
        {list.status === "loading" ? <Loading label="Loading strategies…" /> : null}
        {list.status === "unavailable" ? <Unavailable message={list.error} onRetry={() => void refresh()} /> : null}
        {list.status === "ready" && list.data.length === 0 ? (
          <div className="p-1 text-[11px] text-content/45">No saved strategies yet.</div>
        ) : null}
        {list.status === "ready"
          ? list.data.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-current={editingId === item.id}
                onClick={() => void open(item.id)}
                className={`rounded-md px-2 py-1.5 text-left text-[12px] ${
                  editingId === item.id ? "bg-content/15 text-content" : "text-content/60 hover:bg-content/10"
                }`}
              >
                <div className="truncate">{item.name}</div>
                <div className="text-[10px] text-content/40">{item.market ? <TickerName coin={item.market} /> : "—"}</div>
              </button>
            ))
          : null}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        <Panel title="Grid parameters">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Field label="Name" error={name.trim() ? undefined : "Required to save."}>
              <input aria-label="Strategy name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} className={INPUT} />
            </Field>
            <Field label="Market" error={errors.market}>
              <input
                aria-label="Market"
                value={params.market}
                onChange={(e) => setParams({ ...params, market: e.target.value.trim() })}
                className={INPUT}
              />
              {params.market && coinLabel(params.market) !== params.market ? (
                <TickerName coin={params.market} className="text-[11px] text-content/55" />
              ) : null}
            </Field>
            <Field label="Spacing" error={errors.spacing}>
              <select
                aria-label="Spacing"
                value={params.spacing}
                onChange={(e) => setParams({ ...params, spacing: e.target.value as GridParams["spacing"] })}
                className={INPUT}
              >
                <option value="arithmetic">Arithmetic</option>
                <option value="geometric">Geometric</option>
              </select>
            </Field>
            {GRID_FIELDS.map((field) => (
              <Field key={field.key} label={field.label} error={errors[field.key]}>
                <input
                  aria-label={field.label}
                  type="number"
                  min={field.min}
                  max={field.max}
                  step={field.step}
                  value={Number.isFinite(params[field.key]) ? params[field.key] : ""}
                  onChange={(e) => setParams({ ...params, [field.key]: e.target.value === "" ? NaN : Number(e.target.value) })}
                  className={INPUT}
                />
              </Field>
            ))}
          </div>
          <label className="mt-3 flex flex-col gap-0.5 text-[12px] text-content/50">
            Notes
            <textarea
              aria-label="Notes"
              value={notes}
              maxLength={2000}
              rows={2}
              onChange={(e) => setNotes(e.target.value)}
              className={`${INPUT} h-auto py-1 normal-case tracking-normal`}
            />
          </label>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" className={FILLED} disabled={!valid || !name.trim() || busy} onClick={() => void save()}>
              {editingId ? "Save changes" : "Save strategy"}
            </button>
            <button type="button" className={BUTTON} disabled={!valid} onClick={() => void observe()}>
              Signals
            </button>
            <select aria-label="Replay hours" value={hours} onChange={(e) => setHours(Number(e.target.value))} className={`${INPUT} w-24`}>
              {SIMULATION_HOURS.map((h) => (
                <option key={h} value={h}>
                  {h}h replay
                </option>
              ))}
            </select>
            <button type="button" className={BUTTON} disabled={!valid} onClick={() => void simulate()}>
              Run simulation
            </button>
            <button type="button" className={`${BUTTON} ml-auto`} disabled={!valid} onClick={ask}>
              Ask agent to refine
            </button>
          </div>
          {theirs && theirs.id === editingId ? (
            <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-amber-400">
              <span>Changed elsewhere while you were editing: {theirs.conflicts.join(", ")}. Yours is not saved.</span>
              <button
                type="button"
                className={BUTTON}
                onClick={async () => {
                  if (!(await askFirst("Discard what you changed in this strategy? This can’t be undone.", "Discard"))) return;
                  setLoaded(theirs.now);
                  setEdited(null);
                  setTheirs(null);
                }}
              >
                Discard my changes
              </button>
              <button
                type="button"
                className={BUTTON}
                onClick={() => {
                  setEdited((mine) => mine && { ...overLatest(mine, theirs.now).written, from: theirs.now });
                  setLoaded(theirs.now);
                  setTheirs(null);
                }}
              >
                Keep mine
              </button>
            </div>
          ) : null}
          {message ? (
            <div role="status" className="mt-2 text-[12px] text-content/60">
              {message}
            </div>
          ) : null}
        </Panel>
        <Panel title="Signals (observation only)">
          <SignalsBody state={signals} />
        </Panel>
        <Panel title="Simulation (modeled)">
          <SimulationBody state={simulation} />
        </Panel>
      </div>
    </div>
  );
}

const INPUT =
  "h-7 w-full rounded-md border border-content/15 bg-transparent px-2 text-[12px] text-content outline-none focus:border-content/30";

function Field({ label, error, children }: { label: string; error?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-0.5 text-[12px] text-content/50">
      {label}
      {children}
      {error ? <span className="text-[#FF8C9C] [html.theme-light_&]:text-[#B02A33]">{error}</span> : null}
    </label>
  );
}

function SignalsBody({ state }: { state: Remote<SignalsResult> }) {
  if (state.status === "idle") return <div className="text-[12px] text-content/45">Run Signals to see the observed 24h range grid.</div>;
  if (state.status === "loading") return <Loading />;
  if (state.status === "unavailable") return <Unavailable message={state.error} />;
  const s = state.data;
  if (s.status === "suppressed") return <Unavailable message={s.reason ? stripDexPrefixes(s.reason) : "Signals are suppressed for this market right now."} />;
  return (
    <div className="space-y-2 text-[12px]">
      <div className="flex flex-wrap gap-x-5 gap-y-1">
        {s.tiles.map((t) => (
          <div key={t.label}>
            <div className="text-[12px] text-content/50">{stripDexPrefixes(t.label)}</div>
            <div className="tabular-nums">{stripDexPrefixes(t.value)}</div>
          </div>
        ))}
      </div>
      <div className="tabular-nums text-content/70">
        Levels: {s.levels.map((level) => formatPrice(level)).join(" · ") || "—"}
      </div>
      {s.warnings.map((w) => (
        <div key={w} className="text-[#F2C36B] [html.theme-light_&]:text-[#855C00]">
          {stripDexPrefixes(w)}
        </div>
      ))}
      <div className="text-[11px] text-content/45">{new Date(s.fetchedAt).toLocaleTimeString()} snapshot. No orders, fees or returns assumed.</div>
    </div>
  );
}

function SimulationBody({ state }: { state: Remote<Simulation> }) {
  if (state.status === "idle") return <div className="text-[12px] text-content/45">Run a simulation to replay this grid over recent live candles.</div>;
  if (state.status === "loading") return <Loading label="Fetching live history and replaying…" />;
  if (state.status === "unavailable") return <Unavailable message={state.error} />;
  const sim = state.data;
  return (
    <div className="space-y-2 text-[12px]">
      <div className="text-[#F2C36B]/90 [html.theme-light_&]:text-[#855C00]">{sim.labelled}</div>
      <table className="w-full tabular-nums" aria-label="Simulation results">
        <thead className="text-[12px] text-content/50">
          <tr>
            <th className="text-left font-medium">Capital</th>
            <th className="text-right font-medium">Net</th>
            <th className="text-right font-medium">Max DD</th>
            <th className="text-right font-medium">Fills</th>
            <th className="text-right font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          {sim.results.map((r) => (
            <tr key={r.capital} className="border-t border-stroke/60">
              <td>${r.capital.toLocaleString("en-US")}</td>
              <td className={`text-right ${signClass(r.netReturnPct)}`}>
                {r.netReturnPct === null ? "—" : formatPercent(r.netReturnPct / 100)}
              </td>
              <td className="text-right">{r.maxDrawdownPct === null ? "—" : `${r.maxDrawdownPct.toFixed(2)}%`}</td>
              <td className="text-right">{r.filledCount ?? "—"}</td>
              <td className="text-right text-content/60" title={r.reason ?? undefined}>
                {r.status}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {sim.notes.map((n) => (
        <div key={n} className="text-[11px] text-content/45">
          {n}
        </div>
      ))}
    </div>
  );
}
