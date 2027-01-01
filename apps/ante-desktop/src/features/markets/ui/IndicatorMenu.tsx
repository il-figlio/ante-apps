import { useRef, useState } from "react";
import { Popover } from "../../../shared/ui/Popover";
import { ChevronDown } from "../../../shared/ui/icons";
import {
  INDICATOR_IDS,
  INDICATOR_META,
  activeIndicators,
  type IndicatorId,
  type IndicatorSettings,
} from "../model/indicatorSettings";
import { DATA_HEX, TYPE, isLightTheme } from "./marketsTokens";

type ChangeIndicator = (id: IndicatorId, patch: Record<string, unknown>) => void;

/**
 * Indicator picker for the price chart (PRD K-3): one row per indicator with a
 * switch and, when on, its parameters. The chart applies every edit through
 * `updateIndicator`, so values are always in range. Typing is held locally and
 * committed on blur or Enter, so a half-typed number never reaches the chart.
 */
export function IndicatorMenu({
  settings,
  onChange,
}: {
  settings: IndicatorSettings;
  onChange: ChangeIndicator;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const count = activeIndicators(settings).length;
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-indicator-menu
        onClick={() => setOpen((v) => !v)}
        className={`pointer-events-auto inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[12px] hover:bg-content/10 hover:text-content ${
          open || count ? "bg-content/10 text-content" : "text-content/60"
        }`}
      >
        Indicators
        {count ? <span className="tabular-nums text-content/60">{count}</span> : null}
        <ChevronDown className="size-3" strokeWidth={1.75} />
      </button>
      {open ? (
        <Popover
          anchor={button}
          side="bottom"
          align="end"
          gap={4}
          width={300}
          role="dialog"
          aria-label="Chart indicators"
          ignore="[data-indicator-menu]"
          onDismiss={() => setOpen(false)}
        >
          <div className="flex max-h-[420px] flex-col overflow-y-auto py-1" data-indicator-list>
            {INDICATOR_IDS.map((id) => (
              <IndicatorRow key={id} id={id} settings={settings} onChange={onChange} />
            ))}
            <div className={`${TYPE.caption} px-3 pb-2 pt-1`}>
              Signals describe past bars. They are observations, not advice.
            </div>
          </div>
        </Popover>
      ) : null}
    </>
  );
}

function IndicatorRow({
  id,
  settings,
  onChange,
}: {
  id: IndicatorId;
  settings: IndicatorSettings;
  onChange: ChangeIndicator;
}) {
  const meta = INDICATOR_META[id];
  const on = settings[id].on;
  const swatch = DATA_HEX[isLightTheme() ? "light" : "dark"][meta.color];
  const values = settings[id] as Record<string, unknown>;
  return (
    <div className="px-3 py-1.5" data-indicator-row={id}>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={`${meta.label} on or off`}
        onClick={() => onChange(id, { on: !on })}
        className="flex w-full items-center gap-2 rounded-md text-left"
      >
        <span
          aria-hidden
          className={`flex size-3.5 shrink-0 items-center justify-center rounded-[4px] border ${on ? "border-transparent" : "border-content/25"}`}
          style={on ? { background: swatch } : undefined}
        />
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] text-content">{meta.label}</span>
          <span className="block truncate text-[11px] text-content/45">{meta.hint}</span>
        </span>
      </button>
      {on ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-[22px]">
          {meta.params.map((p) => (
            <NumberField
              key={p.key}
              label={p.label}
              value={values[p.key] as number}
              min={p.min}
              max={p.max}
              step={p.step}
              onCommit={(v) => onChange(id, { [p.key]: v })}
            />
          ))}
          {id === "grid" ? <GridRange settings={settings} onChange={onChange} /> : null}
        </div>
      ) : null}
    </div>
  );
}

function GridRange({ settings, onChange }: { settings: IndicatorSettings; onChange: ChangeIndicator }) {
  const g = settings.grid;
  return (
    <>
      <NumberField label="Low" value={g.low} min={0} max={1e12} step={0} placeholder="auto" onCommit={(v) => onChange("grid", { low: v })} />
      <NumberField label="High" value={g.high} min={0} max={1e12} step={0} placeholder="auto" onCommit={(v) => onChange("grid", { high: v })} />
      <div role="group" aria-label="Grid spacing" className="flex gap-0.5">
        {(["arithmetic", "geometric"] as const).map((spacing) => (
          <button
            key={spacing}
            type="button"
            aria-pressed={g.spacing === spacing}
            onClick={() => onChange("grid", { spacing })}
            className={`rounded-md px-1.5 py-0.5 text-[11px] ${g.spacing === spacing ? "bg-content/15 text-content" : "text-content/55 hover:bg-content/8 hover:text-content"}`}
          >
            {spacing === "arithmetic" ? "Equal steps" : "Equal ratio"}
          </button>
        ))}
      </div>
    </>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  step,
  placeholder,
  onCommit,
}: {
  label: string;
  value: number | null;
  min: number;
  max: number;
  step: number;
  placeholder?: string;
  /** null clears an optional field. */
  onCommit: (value: number | null) => void;
}) {
  // What is being typed. Null: the field shows what is set.
  const [text, setText] = useState<string | null>(null);
  const commit = () => {
    if (text === null) return;
    const trimmed = text.trim();
    const n = Number(trimmed);
    if (trimmed === "" && placeholder) onCommit(null);
    else if (trimmed !== "" && Number.isFinite(n)) onCommit(n);
    setText(null);
  };
  return (
    <label className="flex items-center gap-1.5 text-[11px] text-content/55">
      {label}
      <input
        type="number"
        inputMode="decimal"
        value={text ?? value ?? ""}
        min={min}
        max={max}
        step={step || "any"}
        placeholder={placeholder}
        aria-label={label}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          // Keys typed here never reach the chart's shortcuts (Escape still dismisses the menu).
          if (e.key !== "Escape") e.stopPropagation();
        }}
        className="w-[64px] rounded-md border border-content/15 bg-transparent px-1.5 py-0.5 text-[12px] tabular-nums text-content outline-none focus:border-content/40"
      />
    </label>
  );
}
