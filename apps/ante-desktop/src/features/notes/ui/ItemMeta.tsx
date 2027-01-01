import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { Check, Clock, Plus, X } from "../../../shared/ui/icons";
import { listAntes, anteLook } from "../../antes/model/ante";
import {
  folderRows,
  fromLocalInput,
  ITEM_KIND_LABEL,
  reminderFired,
  SNOOZE_LABEL,
  snoozeUntil,
  toLocalInput,
  type ItemFolder,
  type SnoozeChoice,
} from "../items";
import { fieldVisible, type NotesConfig } from "../notesConfig";
import {
  dropEntry,
  editEntry,
  finishEntry,
  noteDraft,
  patchEntry,
  subscribeNoteDrafts,
  typeEntry,
  type EntryEdit,
} from "../noteDrafts";
import type { ChecklistEntry, ItemKind, ItemPatch, Note } from "../notes";

/** The Ante agents an item can be assigned to. */
export function useAssignees(): { id: string; name: string }[] {
  return useMemo(
    () => [
      { id: "me", name: "Me" },
      ...listAntes().map((ante) => ({ id: ante.id, name: anteLook(ante).name })),
    ],
    [],
  );
}

export function StatusDot({ color }: { color?: string }) {
  return (
    <span
      aria-hidden
      className="inline-block size-2 shrink-0 rounded-full border border-content/25"
      style={color ? { backgroundColor: color, borderColor: color } : undefined}
    />
  );
}

/** A field as a native select: keyboard friendly and screen-reader labelled. */
function Chip({
  label,
  dot,
  children,
}: {
  label: string;
  dot?: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="inline-flex h-6 items-center gap-1.5 rounded-md bg-content/8 pl-2 pr-1 text-[11px] text-content/70 focus-within:ring-1 focus-within:ring-content/30">
      <span className="sr-only">{label}</span>
      {dot}
      {children}
    </label>
  );
}

const selectClass =
  "h-6 max-w-40 cursor-pointer border-0 bg-transparent pr-1 text-[11px] text-content outline-none";

export function ItemMeta({
  item,
  config,
  folders,
  onPatch,
}: {
  item: Note;
  config: NotesConfig;
  folders: ItemFolder[];
  onPatch: (patch: ItemPatch) => void;
}) {
  const kind: ItemKind = item.kind ?? "note";
  const show = (field: Parameters<typeof fieldVisible>[2]) =>
    fieldVisible(config, kind, field);
  const assignees = useAssignees();
  const rows = useMemo(() => folderRows(folders), [folders]);
  const status = config.statuses.find((s) => s.id === item.status);
  const priority = config.priorities.find((p) => p.id === item.priority);
  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Chip label="Kind">
          <select
            value={kind}
            onChange={(event) => {
              const next = event.target.value as ItemKind;
              onPatch({
                kind: next,
                ...(next === "ticket" && !item.status
                  ? { status: config.statuses.find((s) => !s.closed)?.id ?? null }
                  : {}),
              });
            }}
            className={selectClass}
          >
            {(Object.keys(ITEM_KIND_LABEL) as ItemKind[]).map((value) => (
              <option key={value} value={value}>
                {ITEM_KIND_LABEL[value]}
              </option>
            ))}
          </select>
        </Chip>
        {show("status") ? (
          <Chip label="Status" dot={<StatusDot color={status?.color} />}>
            <select
              value={item.status ?? ""}
              onChange={(event) => {
                const next = config.statuses.find((s) => s.id === event.target.value);
                onPatch({
                  status: next?.id ?? null,
                  done: !!next?.closed,
                });
              }}
              className={selectClass}
            >
              <option value="">No status</option>
              {config.statuses.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
              {item.status && !status ? (
                <option value={item.status}>{item.status}</option>
              ) : null}
            </select>
          </Chip>
        ) : null}
        {show("priority") ? (
          <Chip label="Priority" dot={<StatusDot color={priority?.color} />}>
            <select
              value={item.priority ?? ""}
              onChange={(event) => onPatch({ priority: event.target.value || null })}
              className={selectClass}
            >
              <option value="">No priority</option>
              {config.priorities.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
              {item.priority && !priority ? (
                <option value={item.priority}>{item.priority}</option>
              ) : null}
            </select>
          </Chip>
        ) : null}
        {show("assignee") ? (
          <Chip label="Assignee">
            <select
              value={item.assignee ?? ""}
              onChange={(event) => onPatch({ assignee: event.target.value || null })}
              className={selectClass}
            >
              <option value="">Unassigned</option>
              {assignees.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
              {item.assignee && !assignees.some((a) => a.id === item.assignee) ? (
                <option value={item.assignee}>{item.assignee}</option>
              ) : null}
            </select>
          </Chip>
        ) : null}
        {show("folder") ? (
          <Chip label="Folder">
            <select
              value={item.folderId ?? ""}
              onChange={(event) => onPatch({ folderId: event.target.value || null })}
              className={selectClass}
            >
              <option value="">No folder</option>
              {rows.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.path}
                </option>
              ))}
            </select>
          </Chip>
        ) : null}
        {kind === "todo" ? (
          <label className="inline-flex h-6 items-center gap-1.5 text-[11px] text-content/70">
            <input
              type="checkbox"
              checked={item.done ?? false}
              onChange={(event) => onPatch({ done: event.target.checked })}
            />
            Done
          </label>
        ) : null}
      </div>
      {show("due") || show("reminder") ? (
        <div className="flex min-w-0 flex-wrap items-center gap-3 text-[11px] text-content/60">
          {show("due") ? (
            <DateField
              label="Due"
              value={item.dueAt}
              onChange={(value) => onPatch({ dueAt: value ?? null })}
            />
          ) : null}
          {show("reminder") ? (
            <DateField
              label="Remind"
              value={item.remindAt}
              onChange={(value) => onPatch({ remindAt: value ?? null })}
            />
          ) : null}
        </div>
      ) : null}
      {show("reminder") && reminderFired(item) ? (
        <SnoozeRow
          onSnooze={(choice) => onPatch({ remindAt: snoozeUntil(choice) })}
          onDismiss={() => onPatch({ remindAt: null })}
        />
      ) : null}
      {show("linkedSession") && item.linkedSessionId ? (
        <div className="flex items-center gap-1.5 text-[11px] text-content/55">
          <span>Linked session</span>
          <span className="max-w-64 truncate text-content/75">{item.linkedSessionId}</span>
          <button
            type="button"
            aria-label="Unlink session"
            title="Unlink session"
            onClick={() => onPatch({ linkedSessionId: null })}
            className="grid size-4 place-items-center rounded text-content/40 hover:bg-content/10 hover:text-content"
          >
            <X className="size-2.5" strokeWidth={1.75} />
          </button>
        </div>
      ) : null}
      {show("checklist") ? (
        <Checklist item={item} />
      ) : null}
    </div>
  );
}

function DateField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number | undefined;
  onChange: (value: number | undefined) => void;
}) {
  return (
    <label className="inline-flex items-center gap-1.5">
      <span>{label}</span>
      <input
        type="datetime-local"
        value={toLocalInput(value)}
        onChange={(event) => onChange(fromLocalInput(event.target.value))}
        className="h-6 rounded-md bg-content/8 px-1.5 text-[11px] text-content outline-none focus:ring-1 focus:ring-content/30"
      />
      {value !== undefined ? (
        <button
          type="button"
          aria-label={`Clear ${label.toLowerCase()}`}
          title={`Clear ${label.toLowerCase()}`}
          onClick={() => onChange(undefined)}
          className="grid size-4 place-items-center rounded text-content/40 hover:bg-content/10 hover:text-content"
        >
          <X className="size-2.5" strokeWidth={1.75} />
        </button>
      ) : null}
    </label>
  );
}

const SNOOZES: SnoozeChoice[] = ["10m", "1h", "tomorrow"];

export function SnoozeRow({
  onSnooze,
  onDismiss,
}: {
  onSnooze: (choice: SnoozeChoice) => void;
  onDismiss: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11px]" role="group" aria-label="Snooze reminder">
      <Clock className="size-3 text-content/50" strokeWidth={1.75} />
      <span className="text-content/60">Snooze</span>
      {SNOOZES.map((choice) => (
        <button
          key={choice}
          type="button"
          onClick={() => onSnooze(choice)}
          className="h-6 rounded-md bg-content/8 px-2 text-content/75 hover:bg-content/15 hover:text-content"
        >
          {SNOOZE_LABEL[choice]}
        </button>
      ))}
      <button
        type="button"
        onClick={onDismiss}
        className="h-6 rounded-md px-2 text-content/55 hover:bg-content/10 hover:text-content"
      >
        Dismiss
      </button>
    </div>
  );
}

function ChecklistText({ item, entry, edit }: { item: Note; entry: ChecklistEntry; edit: EntryEdit | undefined }) {
  return (
    <input
      value={edit?.text ?? entry.text}
      aria-label="Checklist item"
      spellCheck={false}
      onChange={(event) => editEntry(item.id, entry, event.target.value)}
      onBlur={() => void (edit && finishEntry(item.id, entry.id))}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
      className={`min-w-0 flex-1 border-0 bg-transparent p-0 text-[13px] outline-none ${
        entry.done ? "text-content/40 line-through" : "text-content"
      }`}
    />
  );
}

function RemoveEntry({ text, onRemove }: { text: string; onRemove: () => void }) {
  return (
    <button
      type="button"
      aria-label={`Remove ${text}`}
      title="Remove"
      onClick={onRemove}
      className="grid size-4 place-items-center rounded text-content/35 opacity-0 hover:bg-content/10 hover:text-content focus:opacity-100 group-hover:opacity-100"
    >
      <X className="size-2.5" strokeWidth={1.75} />
    </button>
  );
}

/** What is typed here and not saved is in `noteDrafts`, so it stays when the note is closed. */
function Checklist({ item }: { item: Note }) {
  const draft = useSyncExternalStore(subscribeNoteDrafts, () => noteDraft(item.id));
  const [error, setError] = useState<string | null>(null);
  const entries = item.checklist ?? [];
  const waiting = draft?.added.filter((entry) => !entries.some((each) => each.id === entry.id)) ?? [];
  const typed = draft?.typed ?? "";
  const done = entries.filter((e) => e.done).length;
  const change = (entry: ChecklistEntry, to: { done: boolean } | null) => {
    setError(null);
    const typedOver = draft?.entries[entry.id]?.text.trim();
    void patchEntry(item, entry.id, typedOver === undefined ? [entry.text] : [entry.text, typedOver], to).catch((error: unknown) =>
      setError(error instanceof Error ? error.message : String(error)),
    );
  };
  return (
    <div className="flex flex-col gap-1" role="group" aria-label="Checklist">
      <div className="flex items-center gap-2 text-[11px] text-content/55">
        <span>Checklist</span>
        {entries.length ? (
          <span className="tabular-nums">
            {done}/{entries.length}
          </span>
        ) : null}
      </div>
      <ul className="flex flex-col">
        {entries.map((entry) => (
          <li key={entry.id} className="group flex items-center gap-2 py-0.5">
            <input
              type="checkbox"
              checked={entry.done}
              aria-label={entry.text}
              onChange={(event) => change(entry, { done: event.target.checked })}
            />
            <ChecklistText item={item} entry={entry} edit={draft?.entries[entry.id]} />
            <RemoveEntry text={entry.text} onRemove={() => change(entry, null)} />
          </li>
        ))}
        {waiting.map((entry) => (
          <li key={entry.id} className="group flex items-center gap-2 py-0.5">
            <input type="checkbox" checked={false} disabled aria-label={entry.text} />
            <span className="min-w-0 flex-1 text-[13px] text-content/60">{entry.text}</span>
            <RemoveEntry
              text={entry.text}
              onRemove={() => {
                dropEntry(item.id, entry.id);
                // Its save may be under way.
                change(entry, null);
              }}
            />
          </li>
        ))}
      </ul>
      {error ? (
        <p role="alert" className="text-[12px] text-red-400/90">
          {error}
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <Plus className="size-3 text-content/40" strokeWidth={1.75} />
        <input
          value={typed}
          onChange={(event) => typeEntry(item.id, event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void finishEntry(item.id);
            }
          }}
          onBlur={() => void finishEntry(item.id)}
          aria-label="Add checklist item"
          placeholder="Add item…"
          spellCheck={false}
          className="min-w-0 flex-1 border-0 bg-transparent p-0 text-[13px] text-content outline-none placeholder:text-content/35"
        />
        {typed.trim() ? <Check className="size-3 text-content/40" strokeWidth={1.75} /> : null}
      </div>
    </div>
  );
}
