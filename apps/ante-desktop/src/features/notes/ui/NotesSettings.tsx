import { askFirst } from "../../../platform/tauri/askFirst";
import { useState, useSyncExternalStore } from "react";
import { Plus, X } from "../../../shared/ui/icons";
import {
  DEFAULT_NOTES_CONFIG,
  ITEM_FIELDS,
  ITEM_FIELD_LABEL,
  loadNotesConfig,
  resetNotesConfig,
  saveNotesConfig,
  subscribeNotesConfig,
  uniqueDefId,
  type ItemField,
  type NotesConfig,
  type PriorityDef,
  type StatusDef,
} from "../notesConfig";
import { ITEM_KIND_LABEL } from "../items";
import { moveItem } from "../../../shared/lib/reorder";
import type { ItemKind } from "../notes";

const KINDS: ItemKind[] = ["note", "todo", "ticket"];

function move<T extends { id: string }>(list: T[], id: string, delta: -1 | 1): T[] {
  const from = list.findIndex((item) => item.id === id);
  return from < 0 ? list : moveItem(list, from, from + delta);
}

/** The last one stays: a ticket needs a status and a priority. */
function remove<T extends { id: string }>(list: T[], id: string): T[] {
  return list.length <= 1 ? list : list.filter((item) => item.id !== id);
}

function patch<T extends { id: string }>(list: T[], id: string, change: Partial<T>): T[] {
  return list.map((item) => (item.id === id ? { ...item, ...change } : item));
}

const inputClass =
  "h-7 min-w-0 rounded-md bg-content/8 px-2 text-[12px] text-content outline-none focus:ring-1 focus:ring-content/30";
const iconButton =
  "grid size-6 shrink-0 place-items-center rounded-md text-content/45 hover:bg-content/10 hover:text-content disabled:opacity-30";

/** Settings › Notes: statuses, priorities and the fields each kind shows. */
export function NotesSettings() {
  const config = useSyncExternalStore(
    subscribeNotesConfig,
    loadNotesConfig,
    () => DEFAULT_NOTES_CONFIG,
  );
  const update = (change: (stored: NotesConfig) => NotesConfig) =>
    saveNotesConfig(change(loadNotesConfig()));
  const setStatuses = (change: (list: StatusDef[]) => StatusDef[]) =>
    update((stored) => ({ ...stored, statuses: change(stored.statuses) }));
  const setPriorities = (change: (list: PriorityDef[]) => PriorityDef[]) =>
    update((stored) => ({ ...stored, priorities: change(stored.priorities) }));
  const setStatus = (id: string, change: Partial<StatusDef>) =>
    setStatuses((list) => patch(list, id, change));
  const setPriority = (id: string, change: Partial<PriorityDef>) =>
    setPriorities((list) => patch(list, id, change));
  const toggleField = (kind: ItemKind, field: ItemField, on: boolean) =>
    update((stored) => ({
      ...stored,
      fields: {
        ...stored.fields,
        [kind]: ITEM_FIELDS.filter((f) =>
          f === field ? on : stored.fields[kind].includes(f),
        ),
      },
    }));

  return (
    <div className="flex flex-col" aria-label="Notes customization">
      <section className="flex flex-col gap-2 border-b border-content/5 px-4 py-3.5" aria-label="Ticket statuses">
        <h3 className="text-[13px] font-medium text-content">Statuses</h3>
        <p className="text-[12px] leading-relaxed text-content/45">
          Board columns, in order. Closed statuses (Done, Canceled) count a ticket as finished.
        </p>
        <ul className="flex flex-col gap-1">
          {config.statuses.map((status, index) => (
            <li key={status.id} className="flex items-center gap-2">
              <input
                type="color"
                value={status.color}
                aria-label={`${status.name} color`}
                onChange={(event) => setStatus(status.id, { color: event.target.value })}
                className="size-6 shrink-0 cursor-pointer rounded border-0 bg-transparent p-0"
              />
              <NameInput
                label="Status name"
                name={status.name}
                onSave={(name) => setStatus(status.id, { name })}
              />
              <label className="flex items-center gap-1.5 text-[11px] text-content/60">
                <input
                  type="checkbox"
                  checked={!!status.closed}
                  onChange={(event) => setStatus(status.id, { closed: event.target.checked })}
                />
                Closed
              </label>
              <span className="flex-1" />
              <button type="button" aria-label={`Move ${status.name} up`} title="Move up" disabled={index === 0} onClick={() => setStatuses((list) => move(list, status.id, -1))} className={iconButton}>
                ↑
              </button>
              <button type="button" aria-label={`Move ${status.name} down`} title="Move down" disabled={index === config.statuses.length - 1} onClick={() => setStatuses((list) => move(list, status.id, 1))} className={iconButton}>
                ↓
              </button>
              <button type="button" aria-label={`Remove ${status.name}`} title="Remove" disabled={config.statuses.length <= 1} onClick={() => void askFirst(`Remove the status “${status.name}”?`, "Remove").then((yes) => yes && setStatuses((list) => remove(list, status.id)))} className={iconButton}>
                <X className="size-3" strokeWidth={1.75} />
              </button>
            </li>
          ))}
        </ul>
        <button
          type="button"
          onClick={() =>
            setStatuses((list) => [
              ...list,
              {
                id: uniqueDefId("status", list.map((s) => s.id)),
                name: "New status",
                color: "#8b8680",
              },
            ])
          }
          className="inline-flex h-7 w-fit items-center gap-1.5 rounded-md px-2 text-[12px] text-content/65 hover:bg-content/10 hover:text-content"
        >
          <Plus className="size-3" strokeWidth={1.75} />
          Add status
        </button>
      </section>

      <section className="flex flex-col gap-2 border-b border-content/5 px-4 py-3.5" aria-label="Priorities">
        <h3 className="text-[13px] font-medium text-content">Priorities</h3>
        <p className="text-[12px] leading-relaxed text-content/45">Highest first.</p>
        <ul className="flex flex-col gap-1">
          {config.priorities.map((priority, index) => (
            <li key={priority.id} className="flex items-center gap-2">
              <input
                type="color"
                value={priority.color ?? "#8b8680"}
                aria-label={`${priority.name} color`}
                onChange={(event) => setPriority(priority.id, { color: event.target.value })}
                className="size-6 shrink-0 cursor-pointer rounded border-0 bg-transparent p-0"
              />
              <NameInput
                label="Priority name"
                name={priority.name}
                onSave={(name) => setPriority(priority.id, { name })}
              />
              <span className="flex-1" />
              <button type="button" aria-label={`Move ${priority.name} up`} title="Move up" disabled={index === 0} onClick={() => setPriorities((list) => move(list, priority.id, -1))} className={iconButton}>
                ↑
              </button>
              <button type="button" aria-label={`Move ${priority.name} down`} title="Move down" disabled={index === config.priorities.length - 1} onClick={() => setPriorities((list) => move(list, priority.id, 1))} className={iconButton}>
                ↓
              </button>
              <button type="button" aria-label={`Remove ${priority.name}`} title="Remove" disabled={config.priorities.length <= 1} onClick={() => void askFirst(`Remove the priority “${priority.name}”?`, "Remove").then((yes) => yes && setPriorities((list) => remove(list, priority.id)))} className={iconButton}>
                <X className="size-3" strokeWidth={1.75} />
              </button>
            </li>
          ))}
        </ul>
        <button
          type="button"
          onClick={() =>
            setPriorities((list) => [
              ...list,
              { id: uniqueDefId("priority", list.map((p) => p.id)), name: "New priority" },
            ])
          }
          className="inline-flex h-7 w-fit items-center gap-1.5 rounded-md px-2 text-[12px] text-content/65 hover:bg-content/10 hover:text-content"
        >
          <Plus className="size-3" strokeWidth={1.75} />
          Add priority
        </button>
      </section>

      <section className="flex flex-col gap-2 border-b border-content/5 px-4 py-3.5" aria-label="Visible fields">
        <h3 className="text-[13px] font-medium text-content">Fields</h3>
        <p className="text-[12px] leading-relaxed text-content/45">Which fields each kind shows in the editor.</p>
        <div className="grid grid-cols-[minmax(0,1fr)_repeat(3,4.5rem)] items-center gap-y-1 text-[12px]">
          <span />
          {KINDS.map((kind) => (
            <span key={kind} className="text-center text-[11px] text-content/50">
              {ITEM_KIND_LABEL[kind]}
            </span>
          ))}
          {ITEM_FIELDS.map((field) => (
            <FieldRow key={field} field={field} config={config} onToggle={toggleField} />
          ))}
        </div>
      </section>

      <div className="border-b border-content/5 px-4 py-3">
        <button
          type="button"
          onClick={() => void askFirst("Reset the settings of Notes? Your own statuses and priorities are lost. This can’t be undone.", "Reset").then((yes) => yes && resetNotesConfig())}
          className="inline-flex h-7 w-fit items-center rounded-md px-2 text-[12px] text-content/65 hover:bg-content/10 hover:text-content"
        >
          Reset to defaults
        </button>
      </div>
    </div>
  );
}

function NameInput({
  label,
  name,
  onSave,
}: {
  label: string;
  name: string;
  onSave: (name: string) => void;
}) {
  // What is being typed. Null: the field shows what is saved.
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      value={draft ?? name}
      aria-label={label}
      spellCheck={false}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        const typed = draft?.trim();
        if (typed && typed !== name) onSave(typed);
        setDraft(null);
      }}
      className={`${inputClass} w-44`}
    />
  );
}

function FieldRow({
  field,
  config,
  onToggle,
}: {
  field: ItemField;
  config: NotesConfig;
  onToggle: (kind: ItemKind, field: ItemField, on: boolean) => void;
}) {
  return (
    <>
      <span className="text-content/75">{ITEM_FIELD_LABEL[field]}</span>
      {KINDS.map((kind) => (
        <input
          key={kind}
          type="checkbox"
          className="justify-self-center"
          aria-label={`${ITEM_FIELD_LABEL[field]} on ${ITEM_KIND_LABEL[kind]}`}
          checked={config.fields[kind].includes(field)}
          onChange={(event) => onToggle(kind, field, event.target.checked)}
        />
      ))}
    </>
  );
}
