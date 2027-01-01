import { chooseAnother } from "../model/retiredHarnesses";
import type { HarnessId } from "../model/session";
import {
  Check,
  ChevronDown,
  Lock,
  Pencil,
  Shield,
  Sparkles,
} from "../../../shared/ui/icons";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  RUNTIME_MODE_HINT,
  RUNTIME_MODE_LABEL,
  RUNTIME_MODE_SUMMARY,
  RUNTIME_MODES,
  type RuntimeMode,
} from "../model/session";
import { Popover } from "../../../shared/ui/Popover";
import { useVisibleAccessOption } from "./useVisibleAccessOption";

type Props = {
  value: RuntimeMode;
  onChange: (mode: RuntimeMode) => void;
  onClose?: () => void;
  busy?: boolean;
  side?: "top" | "bottom";
  variant?: "pill" | "plain";
};

const MENU_WIDTH = 288;

const ICONS: Record<RuntimeMode, typeof Lock> = {
  supervised: Lock,
  "auto-accept-edits": Pencil,
  auto: Sparkles,
  "full-access": Shield,
};

/** In place of the picker for an agent that Ante no longer runs. */
export function RetiredNote({ harness }: { harness: HarnessId }) {
  return (
    <span data-retired-agent title={chooseAnother(harness)} className="flex min-h-6.5 min-w-0 items-center px-1.5 text-[11px] leading-tight text-content/70">
      {chooseAnother(harness)}
    </span>
  );
}

export function AccessPicker({
  value,
  onChange,
  onClose,
  busy = false,
  side = "top",
  variant = "pill",
}: Props) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(() =>
    Math.max(0, RUNTIME_MODES.indexOf(value)),
  );
  const root = useRef<HTMLDivElement>(null);
  const listId = useId();
  const activeOption = useVisibleAccessOption(active, open);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const Icon = ICONS[value];

  const dismiss = (restore: boolean) => {
    setOpen(false);
    if (restore) onCloseRef.current?.();
  };

  useEffect(() => {
    if (!open) return;
    setActive(Math.max(0, RUNTIME_MODES.indexOf(value)));
    // During the popover's first layout pass the list is hidden for measurement.
    const frame = requestAnimationFrame(() => {
      activeOption.current?.parentElement?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, value, activeOption]);

  const pick = (mode: RuntimeMode) => {
    onChange(mode);
    dismiss(true);
  };

  const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(RUNTIME_MODES.length - 1, i + 1));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
      return;
    }
    if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      setActive(e.key === "Home" ? 0 : RUNTIME_MODES.length - 1);
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const mode = RUNTIME_MODES[active];
      if (mode) pick(mode);
    }
  };

  return (
    <div ref={root} className="relative">
      <button
        type="button"
        data-access-picker-trigger
        title={`${RUNTIME_MODE_HINT[value]}${busy ? " Changes apply to the next turn." : ""}`}
        aria-label={RUNTIME_MODE_LABEL[value]}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-haspopup="listbox"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (open) {
            dismiss(true);
            return;
          }
          setOpen(true);
        }}
        className={
          variant === "plain"
            ? `-mx-1.5 flex h-7 max-w-52 items-center gap-2 rounded-md px-1.5 text-[12px] text-content/85 ${
                open ? "bg-content/8" : "hover:bg-content/6"
              }`
            : `flex h-6.5 max-w-52 items-center gap-1 rounded-md px-1.5 ${
                open
                  ? "bg-selection text-content"
                  : "bg-selection text-content hover:bg-selection-hover"
              }`
        }
      >
        <Icon
          className={`size-3.5 shrink-0 ${value === "full-access" ? "text-amber-400/90" : ""}`}
          strokeWidth={1.75}
        />
        <span
          className={`min-w-0 truncate ${variant === "plain" ? "" : "text-[11px]"}`}
        >
          {RUNTIME_MODE_LABEL[value]}
        </span>
        <ChevronDown
          className={`size-3 shrink-0 text-content/50 ${open ? "rotate-180" : ""}`}
          strokeWidth={1.75}
        />
      </button>
      {open ? (
        <Popover
          anchor={root}
          side={side}
          width={MENU_WIDTH}
          onDismiss={(reason) => dismiss(reason === "escape")}
          role="listbox"
          id={listId}
          aria-activedescendant={`${listId}-${active}`}
          aria-label="Access"
          data-access-picker
          tabIndex={-1}
          onKeyDown={onMenuKey}
          className="min-h-0 overflow-y-auto overscroll-contain p-1"
        >
          {RUNTIME_MODES.map((mode, index) => {
            const ModeIcon = ICONS[mode];
            const selected = mode === value;
            const highlighted = index === active;
            return (
              <button
                key={mode}
                ref={highlighted ? activeOption : undefined}
                id={`${listId}-${index}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-label={RUNTIME_MODE_LABEL[mode]}
                aria-description={RUNTIME_MODE_HINT[mode]}
                title={RUNTIME_MODE_HINT[mode]}
                aria-selected={selected}
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={() => setActive(index)}
                onClick={() => pick(mode)}
                className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left ${
                  highlighted
                    ? "bg-selection text-content"
                    : "text-content hover:bg-content/5"
                }`}
              >
                <ModeIcon
                  className={`mt-0.5 size-3.5 shrink-0 ${mode === "full-access" ? "text-amber-400/90" : "text-content/70"}`}
                  strokeWidth={1.75}
                />
                <span className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]">
                  <span className="block text-[13px] font-medium leading-4">
                    {RUNTIME_MODE_LABEL[mode]}
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-4 text-content/65">
                    {RUNTIME_MODE_SUMMARY[mode]}
                  </span>
                </span>
                {selected ? <Check className="mt-0.5 size-3.5 shrink-0 text-accent" /> : null}
              </button>
            );
          })}
          {busy ? (
            <p className="px-2 py-1.5 text-[11px] leading-4 text-content/50">
              Access changes apply to the next turn. Stop and resend to apply
              them now.
            </p>
          ) : null}
        </Popover>
      ) : null}
    </div>
  );
}
