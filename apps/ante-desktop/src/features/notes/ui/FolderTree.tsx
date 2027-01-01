import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Folder, FolderPlus, Pencil, Trash2 } from "../../../shared/ui/icons";
import {
  folderRows,
  folderSubtreeIds,
  type ItemFolder, type ItemFolderSave,
} from "../items";

/** undefined: every item; null: items in no folder; string: one folder (and its sub-folders). */
export type FolderSelection = string | null | undefined;

export const ITEM_DRAG_TYPE = "application/x-ante-item";

type Props = {
  folders: ItemFolder[];
  total: number;
  counts: ReadonlyMap<string | null, number>;
  selected: FolderSelection;
  onSelect: (selection: FolderSelection) => void;
  onCreate: (name: string, parentId?: string) => void | Promise<void>;
  onSave: (folder: ItemFolderSave) => void | Promise<void>;
  onDelete: (folder: ItemFolder) => void | Promise<void>;
  onDropItem: (itemId: string, folderId: string | null) => void | Promise<void>;
};

export function FolderTree({
  folders,
  total,
  counts,
  selected,
  onSelect,
  onCreate,
  onSave,
  onDelete,
  onDropItem,
}: Props) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [editing, setEditing] = useState<string | null>(null);
  const [creating, setCreating] = useState<{ parentId?: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null | undefined>(undefined);
  const rows = useMemo(
    () => folderRows(folders, (id) => !collapsed.has(id)),
    [folders, collapsed],
  );
  const hasChildren = (id: string) => folders.some((f) => f.parentId === id);

  const drop = (target: string | null) => ({
    onDragOver: (event: React.DragEvent) => {
      if (![...event.dataTransfer.types].includes(ITEM_DRAG_TYPE)) return;
      event.preventDefault();
      setDropTarget(target);
    },
    onDragLeave: () => setDropTarget(undefined),
    onDrop: (event: React.DragEvent) => {
      const id = event.dataTransfer.getData(ITEM_DRAG_TYPE);
      setDropTarget(undefined);
      if (!id) return;
      event.preventDefault();
      void onDropItem(id, target);
    },
  });

  const rowClass = (active: boolean, over: boolean) =>
    `group flex h-7 items-center gap-1 rounded-md pr-1 text-[12px] ${
      over ? "bg-accent/15" : active ? "bg-selection text-content" : "text-content/70 hover:bg-content/5 hover:text-content"
    }`;

  return (
    <nav aria-label="Folders" className="flex flex-col gap-0.5 p-1.5">
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-current={selected === undefined ? "true" : undefined}
          onClick={() => onSelect(undefined)}
          className={`${rowClass(selected === undefined, false)} min-w-0 flex-1 px-2 text-left`}
        >
          <span className="min-w-0 flex-1 truncate">All items</span>
          <span className="text-[11px] tabular-nums text-content/40">{total || ""}</span>
        </button>
        <button
          type="button"
          title="New folder"
          aria-label="New folder"
          onClick={() => setCreating({})}
          className="grid size-6 shrink-0 place-items-center rounded-md text-content/45 hover:bg-content/10 hover:text-content"
        >
          <FolderPlus className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>
      {rows.map((row) => {
        const active = selected === row.id;
        const open = !collapsed.has(row.id);
        return (
          <div key={row.id}>
            {editing === row.id ? (
              <FolderEditor
                folder={row}
                folders={folders}
                depth={row.depth}
                onCancel={() => setEditing(null)}
                onSave={async (value) => {
                  setEditing(null);
                  await onSave(value);
                }}
              />
            ) : (
              <div
                className={rowClass(active, dropTarget === row.id)}
                style={{ paddingLeft: 4 + row.depth * 12 }}
                {...drop(row.id)}
                onKeyDown={(event) => {
                  if (event.key === "F2") {
                    event.preventDefault();
                    setEditing(row.id);
                  } else if (event.key === "Delete" || event.key === "Backspace") {
                    if (event.target !== event.currentTarget && (event.target as HTMLElement).tagName !== "BUTTON") return;
                    event.preventDefault();
                    void onDelete(row);
                  }
                }}
              >
                <button
                  type="button"
                  aria-label={open ? `Collapse ${row.name}` : `Expand ${row.name}`}
                  tabIndex={-1}
                  onClick={() =>
                    setCollapsed((current) => {
                      const next = new Set(current);
                      if (next.has(row.id)) next.delete(row.id);
                      else next.add(row.id);
                      return next;
                    })
                  }
                  className={`grid size-4 shrink-0 place-items-center text-content/40 ${hasChildren(row.id) ? "" : "invisible"}`}
                >
                  {open ? <ChevronDown className="size-3" strokeWidth={1.75} /> : <ChevronRight className="size-3" strokeWidth={1.75} />}
                </button>
                <button
                  type="button"
                  aria-current={active ? "true" : undefined}
                  title={row.path}
                  onClick={() => onSelect(row.id)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                >
                  <Folder className="size-3 shrink-0 text-content/45" strokeWidth={1.75} />
                  <span className="min-w-0 flex-1 truncate">{row.name}</span>
                  <span className="text-[11px] tabular-nums text-content/40">
                    {[...folderSubtreeIds(folders, row.id)].reduce((n, id) => n + (counts.get(id) ?? 0), 0) || ""}
                  </span>
                </button>
                <span className="hidden items-center group-hover:flex group-focus-within:flex">
                  <IconButton label={`New folder in ${row.name}`} onClick={() => setCreating({ parentId: row.id })}>
                    <FolderPlus className="size-3" strokeWidth={1.75} />
                  </IconButton>
                  <IconButton label={`Rename or move ${row.name}`} onClick={() => setEditing(row.id)}>
                    <Pencil className="size-3" strokeWidth={1.75} />
                  </IconButton>
                  <IconButton label={`Delete ${row.name}`} onClick={() => void onDelete(row)}>
                    <Trash2 className="size-3" strokeWidth={1.75} />
                  </IconButton>
                </span>
              </div>
            )}
            {creating?.parentId === row.id ? (
              <NewFolderInput
                depth={row.depth + 1}
                onCancel={() => setCreating(null)}
                onCreate={async (name) => {
                  setCreating(null);
                  await onCreate(name, row.id);
                }}
              />
            ) : null}
          </div>
        );
      })}
      {creating && !creating.parentId ? (
        <NewFolderInput
          depth={0}
          onCancel={() => setCreating(null)}
          onCreate={async (name) => {
            setCreating(null);
            await onCreate(name);
          }}
        />
      ) : null}
      <button
        type="button"
        aria-current={selected === null ? "true" : undefined}
        onClick={() => onSelect(null)}
        {...drop(null)}
        className={`${rowClass(selected === null, dropTarget === null)} px-2 text-left`}
      >
        <span className="min-w-0 flex-1 truncate">No folder</span>
        <span className="text-[11px] tabular-nums text-content/40">{counts.get(null) || ""}</span>
      </button>
    </nav>
  );
}

function IconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="grid size-5 place-items-center rounded text-content/45 hover:bg-content/10 hover:text-content"
    >
      {children}
    </button>
  );
}

function NewFolderInput({
  depth,
  onCreate,
  onCancel,
}: {
  depth: number;
  onCreate: (name: string) => void;
  onCancel: () => void;
}) {
  return (
    <div style={{ paddingLeft: 20 + depth * 12 }} className="py-0.5 pr-1">
      <input
        autoFocus
        aria-label="New folder name"
        placeholder="Folder name"
        spellCheck={false}
        onKeyDown={(event) => {
          if (event.key === "Enter" && event.currentTarget.value.trim()) {
            event.preventDefault();
            onCreate(event.currentTarget.value.trim());
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          }
        }}
        onBlur={onCancel}
        className="h-6 w-full rounded-md bg-content/8 px-2 text-[12px] text-content outline-none placeholder:text-content/35"
      />
    </div>
  );
}

function FolderEditor({
  folder,
  folders,
  depth,
  onSave,
  onCancel,
}: {
  folder: ItemFolder;
  folders: ItemFolder[];
  depth: number;
  onSave: (folder: ItemFolderSave) => void;
  onCancel: () => void;
}) {
  const [began] = useState(folder);
  const [name, setName] = useState(folder.name);
  const [parentId, setParentId] = useState(folder.parentId ?? "");
  const blocked = useMemo(() => folderSubtreeIds(folders, folder.id), [folders, folder.id]);
  const options = useMemo(() => folderRows(folders).filter((row) => !blocked.has(row.id)), [folders, blocked]);
  const submit = () => {
    const next = name.trim();
    if (!next) return onCancel();
    // Only what was changed here: another window may have moved or renamed it meanwhile.
    onSave({
      id: folder.id,
      existing: true,
      ...(next !== began.name ? { name: next } : {}),
      ...(parentId !== (began.parentId ?? "") ? { parentId: parentId || null } : {}),
    });
  };
  return (
    <div
      style={{ paddingLeft: 4 + depth * 12 }}
      className="flex flex-col gap-1 py-1 pr-1"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        } else if (event.key === "Enter") {
          event.preventDefault();
          submit();
        }
      }}
    >
      <input
        autoFocus
        value={name}
        onChange={(event) => setName(event.target.value)}
        aria-label="Folder name"
        spellCheck={false}
        className="h-6 w-full rounded-md bg-content/8 px-2 text-[12px] text-content outline-none"
      />
      <select
        value={parentId}
        onChange={(event) => setParentId(event.target.value)}
        aria-label="Parent folder"
        className="h-6 w-full rounded-md bg-content/8 px-1 text-[11px] text-content outline-none"
      >
        <option value="">Top level</option>
        {options.map((row) => (
          <option key={row.id} value={row.id}>
            {row.path}
          </option>
        ))}
      </select>
      <div className="flex gap-1">
        <button type="button" onClick={submit} className="h-6 rounded-md bg-content px-2 text-[11px] text-background-base hover:bg-content/80">
          Save
        </button>
        <button type="button" onClick={onCancel} className="h-6 rounded-md px-2 text-[11px] text-content/60 hover:bg-content/10">
          Cancel
        </button>
      </div>
    </div>
  );
}
