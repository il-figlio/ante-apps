import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type TextareaHTMLAttributes,
  useEffect,
  useSyncExternalStore,
} from "react";
import { ChevronLeft, type IconComponent } from "../../../shared/ui/icons";
import { IconButton } from "../../../app/shell/titlebar/TitleBar";
import { ANTE_COLORS } from "../model/ante";
import {
  ColorPickerPopover,
  ColorSwatchRow,
} from "../../../shared/ui/ColorPickerPopover";
import { normalizeHex } from "../../../shared/lib/colorUtils";
import { Popover } from "../../../shared/ui/Popover";
import { MarkdownSourceEditor } from "../../sessions/ui/MarkdownSourceEditor";
import { AnteTemplates } from "./AnteTemplates";
import { playCue } from "../../settings/model/sounds";
import {
  MEMORY_MAX_BYTES,
  MEMORY_MAX_LINES,
  memoryWithinBudget,
  type AnteFile,
} from "../model/anteFiles";
import {
  anteFileDraft,
  openAnteFile,
  saveAnteFileDraft,
  showAnteFile,
  subscribeAnteFileDrafts,
  takeTheirs,
  writeAnteFileDraft,
} from "../model/anteFileDraft";

/**
 * The top of a page in the Ante's panel: back, a title, and its actions.
 * Without `onBack` it heads a section of the settings dialog instead.
 */
export function PageHeader({
  title,
  onBack,
  children,
}: {
  title: ReactNode;
  onBack?: () => void;
  children?: ReactNode;
}) {
  return (
    // Same height as the panel's own header, so a page does not jump.
    <header
      className={`flex h-10 shrink-0 items-center gap-1 border-b border-stroke ${
        onBack ? "pl-2" : "pl-4"
      }`}
      style={{
        paddingRight: "calc(0.75rem + var(--ante-window-controls-width, 0px))",
      }}
      data-tauri-drag-region="deep"
    >
      {onBack ? (
        <IconButton label="Back" onClick={onBack}>
          <ChevronLeft className="size-3.5" strokeWidth={1.75} />
        </IconButton>
      ) : null}
      <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium text-content">
        {title}
      </h3>
      {children}
    </header>
  );
}

export function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="border-t border-stroke px-2 pb-4 pt-3">
      <div className="flex items-center justify-between px-2 pb-2">
        <h4 className="text-[11px] font-medium uppercase tracking-wide text-content/40">
          {title}
        </h4>
        {action}
      </div>
      {children}
    </section>
  );
}

export function Property({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-start text-[12px]">
      <dt className="flex h-7 items-center text-content/45">{label}</dt>
      <dd className="flex min-h-7 min-w-0 items-center text-content/85">
        {children}
      </dd>
    </div>
  );
}

/** A setting that is on or off: its name and what it does, then a switch. */
export function SwitchRow({
  label,
  description,
  on,
  onChange,
  disabled = false,
}: {
  label: string;
  description: string;
  on: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div
      className={`flex items-center gap-3 px-3 py-2 ${disabled ? "opacity-40" : ""}`}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-[13px] leading-5 text-content/90">{label}</span>
        <span className="text-[12px] leading-4 text-content/55">
          {description}
        </span>
      </span>
      <button
        type="button"
        role="switch"
        aria-label={label}
        aria-description={description}
        aria-checked={on}
        disabled={disabled}
        onClick={() => {
          onChange(!on);
          playCue("switch");
        }}
        className={`relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed ${
          on ? "bg-accent" : "bg-content/20"
        }`}
      >
        <span
          className={`absolute top-0.5 size-4 rounded-full bg-white transition-[left] ${
            on ? "left-4.5" : "left-0.5"
          }`}
        />
      </button>
    </div>
  );
}

export function Hint({ children }: { children: ReactNode }) {
  return (
    <p className="mt-2 px-2 text-[11px] leading-4 text-content/35">
      {children}
    </p>
  );
}

/** A textarea that grows with what is typed, scrolling past `maxHeight`. */
export function AutoTextarea({
  maxHeight = 320,
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement> & {
  value: string;
  maxHeight?: number;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
  }, [props.value, maxHeight]);
  return <textarea ref={ref} {...props} />;
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="px-2 py-6 text-center text-[12px] text-content/45">
      {children}
    </p>
  );
}

/**
 * An empty tab: its icon over a line on how it fills, centered in the space
 * the list would take.
 */
export function EmptyState({
  icon: Icon,
  children,
}: {
  icon: IconComponent;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-full flex-col items-center justify-center gap-3 px-6 py-10 text-center">
      <Icon
        className="size-4.5 text-content/55"
        strokeWidth={1.75}
        aria-hidden
      />
      <p className="max-w-72 text-[12px] leading-4.5 text-content/55 text-balance">
        {children}
      </p>
    </div>
  );
}

/** Nine presets and the project's custom picker, aligned with the mascots. */
export function ColorPicker({
  current,
  onPick,
  inline = false,
  columns = 10,
}: {
  current: string;
  onPick: (color: string) => void;
  /** Opens the custom picker in place, for use inside another popover. */
  inline?: boolean;
  /** Five lays them out as larger swatches, under the larger mascots. */
  columns?: 5 | 10;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const presetIndex = ANTE_COLORS.findIndex((color) => color === current);
  return (
    <div ref={anchor} role="group" aria-label="Color">
      <ColorSwatchRow
        className={`grid place-items-center px-1 ${
          columns === 5 ? "grid-cols-5 gap-y-2" : "grid-cols-10 gap-0.5"
        }`}
        size={columns === 5 ? "lg" : "sm"}
        colors={ANTE_COLORS}
        labels={[
          "Blue",
          "Coral",
          "Yellow",
          "Green",
          "Pink",
          "Purple",
          "Teal",
          "Orange",
          "Indigo",
        ]}
        colorIndex={presetIndex >= 0 ? presetIndex : undefined}
        customColor={presetIndex < 0 ? current : undefined}
        customPickerOpen={open}
        onPickIndex={(index) => {
          setOpen(false);
          onPick(ANTE_COLORS[index]);
        }}
        onToggleCustom={() => setOpen((value) => !value)}
      />
      {open && inline ? (
        <div className="px-1 pt-2">
          <ColorPickerPopover value={normalizeHex(current)} onChange={onPick} />
        </div>
      ) : open ? (
        <Popover
          anchor={anchor}
          side="bottom"
          align="end"
          width={248}
          onDismiss={() => setOpen(false)}
          className="px-2 pb-2"
        >
          <ColorPickerPopover value={normalizeHex(current)} onChange={onPick} />
        </Popover>
      ) : null}
    </div>
  );
}

/**
 * One of the agent's files, edited in place in a box that grows with its
 * text. Saves on blur over the version it opened, so a change the agent made
 * meanwhile is never overwritten without asking.
 */
export function FileField({
  anteId,
  file,
  value,
  hash,
  label,
  author,
  placeholder,
  autoFocus = false,
}: {
  anteId: string;
  file: AnteFile;
  value: string;
  hash: string;
  label: string;
  /** Who else writes the file, named when it changed under the editor. */
  author: string;
  placeholder: string;
  autoFocus?: boolean;
}) {
  const read = () => anteFileDraft(anteId, file);
  const kept = useSyncExternalStore(subscribeAnteFileDrafts, read, read);
  const draft = kept?.text ?? value;
  const conflict = kept?.conflict ?? false;
  useEffect(() => {
    const close = openAnteFile(anteId, file);
    // Text of last time that was not saved: try again, or say why not.
    void saveAnteFileDraft(anteId, file);
    return close;
  }, [anteId, file]);
  useEffect(
    () => showAnteFile(anteId, file, value, hash),
    [anteId, file, value, hash],
  );
  return (
    <>
      {file === "soul" && (
        <AnteTemplates
          file={file}
          text={draft}
          disabled={conflict}
          onChange={async (edit) => {
            const current = read();
            if (!current || current.conflict) return;
            writeAnteFileDraft(anteId, file, edit(current.text));
            await saveAnteFileDraft(anteId, file, { shown: hash });
          }}
        />
      )}
      <MarkdownSourceEditor
        lineNumbers={false}
        className="min-h-48 grow shrink-0"
        label={label}
        value={draft}
        autoFocus={autoFocus}
        placeholder={placeholder}
        onChange={(text) => {
          showAnteFile(anteId, file, value, hash);
          writeAnteFileDraft(anteId, file, text);
        }}
        onBlur={() => void saveAnteFileDraft(anteId, file, { shown: hash })}
      />
      {conflict ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 px-2 text-[11px] leading-4 text-content/60">
          <span className="min-w-0 flex-1">
            {author} changed this while you were editing.
          </span>
          <button
            type="button"
            onClick={() => takeTheirs(anteId, file, value, hash)}
            className="rounded px-1.5 py-0.5 text-content/70 hover:bg-content/8 hover:text-content"
          >
            Use theirs
          </button>
          <button
            type="button"
            onClick={() =>
              void saveAnteFileDraft(anteId, file, {
                shown: hash,
                overwrite: true,
              })
            }
            className="rounded px-1.5 py-0.5 text-content/70 hover:bg-content/8 hover:text-content"
          >
            Keep mine
          </button>
        </div>
      ) : kept?.error ? (
        <div
          role="alert"
          className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 px-2 text-[11px] leading-4 text-red-500/80"
        >
          <span className="min-w-0 flex-1">Not saved: {kept.error}</span>
          <button
            type="button"
            onClick={() => void saveAnteFileDraft(anteId, file, { shown: hash })}
            className="rounded px-1.5 py-0.5 text-content/70 hover:bg-content/8 hover:text-content"
          >
            Try again
          </button>
        </div>
      ) : null}
    </>
  );
}

/** How much of MEMORY.md loads, against the budget each turn has for it. */
export function MemoryGauge({ memory }: { memory: string }) {
  const budget = memoryWithinBudget(memory);
  const share = Math.max(
    budget.lines / MEMORY_MAX_LINES,
    budget.bytes / MEMORY_MAX_BYTES,
  );
  const tone = budget.droppedLines
    ? "bg-red-500/70"
    : share >= 0.8
      ? "bg-amber-500/70"
      : "bg-content/30";
  return (
    <div className="mt-2 flex items-center gap-2 px-2 text-[11px] leading-4 text-content/45">
      <span className="h-1 flex-1 overflow-hidden rounded-full bg-content/8">
        <span
          className={`block h-full rounded-full ${tone}`}
          style={{ width: `${Math.min(100, share * 100)}%` }}
        />
      </span>
      <span className="shrink-0 tabular-nums">
        {budget.droppedLines
          ? `${budget.droppedLines} lines not loading`
          : `${budget.lines} / ${MEMORY_MAX_LINES} lines`}
      </span>
    </div>
  );
}
