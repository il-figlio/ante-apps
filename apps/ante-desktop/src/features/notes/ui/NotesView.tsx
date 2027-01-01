import { askFirst } from "../../../platform/tauri/askFirst";
import { ChevronDown, LoaderCircle, Plus, Search, File, Trash2, X } from "../../../shared/ui/icons";
import { ask } from "@tauri-apps/plugin-dialog";
import { AskAnteButton } from "../../antes/ui/AskAnteButton";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { flushSync } from "react-dom";
import { useMarkdownMode } from "../../sessions/ui/MarkdownModeToggle";
import { ProjectLogoIcon } from "../../projects/ui/ProjectLogoIcon";
import { ProjectMascot } from "../../projects/ui/ProjectMascot";
import { SearchableProjectPicker } from "../../projects/ui/SearchableProjectPicker";
import { OverlayNav } from "../../../app/shell/titlebar/TitleBar";
import { WindowControls } from "../../../app/shell/titlebar/WindowControls";
import { useDragResize } from "../../../shared/hooks/useDragResize";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { useTabGroupLogos } from "../../projects/hooks/useTabGroupLogos";
import { formatRelativeTime } from "../../inbox/model/githubTasks";
import {
  createNote,
  deleteNote,
  NoteChanged,
  invalidateNotes,
  loadNotes,
  MAX_NOTE_TAGS,
  NOTES_CHANGED_EVENT,
  notePreview,
  noteSourceProject,
  noteTitle,
  peekNotes,
  requestAddNoteToChat,
  type ItemKind,
  type ItemPatch,
  type Note,
} from "../notes";
import {
  clearImportFailure,
  dropNote,
  editNote,
  finishNoteTitle,
  holdPlace,
  keepMyNote,
  moveNote,
  noteDraft,
  noteSeen,
  onNoteSaved,
  openNote,
  patchNote,
  removeNote,
  retryNote,
  saveNote,
  finishTag,
  subscribeNoteDrafts,
  takeTheirNote,
  typeTag,
  typeNoteTitle,
  unsavedNotes,
  type NoteDraft,
} from "../noteDrafts";
import {
  asItem,
  checklistProgress,
  deleteItemFolder,
  folderSubtreeIds,
  ITEM_KIND_LABEL,
  itemProject,
  loadItemFolders,
  reminderFired,
  saveItemFolder,
  type ItemFolderSave,
  snoozeUntil,
  type Item,
  type ItemFolder,
} from "../items";
import {
  defaultStatusId,
  DEFAULT_NOTES_CONFIG,
  fieldVisible,
  loadNotesConfig,
  subscribeNotesConfig,
  type NotesConfig,
} from "../notesConfig";
import { FolderTree, ITEM_DRAG_TYPE, type FolderSelection } from "./FolderTree";
import { ItemBoard } from "./ItemBoard";
import { ItemMeta, SnoozeRow, StatusDot } from "./ItemMeta";
import { ItemFileRow } from "./ItemFileRow";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import {
  insertNoteImagesMarkdown,
  saveNoteImagesFromFiles,
  saveNoteImagesFromPaths,
  type NoteImageAsset,
} from "../noteImages";
import { projectKey, projectName } from "../../../shared/lib/paths";
import { IS_MAC } from "../../../platform/tauri/platform";
import { looksLikeProject, type RecentProject } from "../../projects/model/recents";
import { inProjectScope } from "../../projects/model/projectScope";
import {
  loadTabGroupColors,
  loadTabGroupCustomColors,
  resolveTabGroupColor,
  resolveTabGroupLogo,
} from "../../workspace/model/tabGroups";
import { AgentMarkdown } from "../../sessions/ui/AgentMarkdown";
import { MarkdownSourceEditor } from "../../sessions/ui/MarkdownSourceEditor";

const MIN_WIDTH = 240;
const MAX_WIDTH = 420;
const DEFAULT_WIDTH = 280;

let rememberedWidth = DEFAULT_WIDTH;
let rememberedNoteId: string | null = null;

const KIND_FILTERS: { kind: ItemKind | undefined; label: string }[] = [
  { kind: undefined, label: "All" },
  { kind: "note", label: "Notes" },
  { kind: "todo", label: "To-dos" },
  { kind: "ticket", label: "Tickets" },
];

/** A list that was asked for before a save may arrive after it. The saved note is the newer one then. */
function newerOf(current: Note[], loaded: Note[]): Note[] {
  const shown = new Map(current.map((note) => [note.id, note]));
  return loaded.map((note) => {
    const mine = shown.get(note.id);
    return mine && mine.updatedAt > note.updatedAt ? mine : note;
  });
}

function windowLabel(): string | undefined {
  try {
    return getCurrentWindow().label;
  } catch {
    return undefined;
  }
}

/** The list as it is shown. A note that was deleted elsewhere stays in it while it has text of this person. */
function listed(current: Note[], loaded: Note[]): Note[] {
  const next = newerOf(current, loaded);
  for (const note of next) noteSeen(note);
  const there = new Set(next.map((note) => note.id));
  const missing = unsavedNotes().filter((note) => !there.has(note.id));
  // Saving tells whether it is really gone.
  for (const note of missing) void saveNote(note.id);
  return [...next, ...missing];
}

/**
 * A request to show something in Notes (I-4 quick actions, menu bar). A new
 * `token` is a new request; a request is applied once, even if the view
 * mounts again later with the same one.
 */
export type NotesFocus = { token: number; board?: boolean; itemId?: string };

let handledFocusToken: number | null = null;

type Props = {
  /** Board mode and/or the item to select (e.g. one a quick action created). */
  focus?: NotesFocus | null;
  tabbed?: boolean;
  active?: boolean;
  besideRail?: boolean;
  compactRail?: boolean;
  cwd?: string;
  /** Lists only this project's notes, plus project-less ones. */
  scopeProject?: string;
  recents: RecentProject[];
  onClose: () => void;
  onToggleSidebar?: () => void;
};

export function NotesView({
  focus = null,
  tabbed = false,
  active = true,
  besideRail = false,
  compactRail = false,
  cwd,
  scopeProject,
  recents,
  onClose,
  onToggleSidebar,
}: Props) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const listLock = useLockOverscroll<HTMLDivElement>();
  const resize = useDragResize({
    min: MIN_WIDTH,
    max: () => Math.min(MAX_WIDTH, Math.round(window.innerWidth * 0.5)),
    defaultWidth: DEFAULT_WIDTH,
    initial: rememberedWidth,
    onCommit: (width) => {
      rememberedWidth = width;
    },
  });
  const [notes, setNotes] = useState<Note[]>(() => peekNotes() ?? []);
  const [loading, setLoading] = useState(() => peekNotes() === null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const cached = peekNotes();
    return (
      cached?.find((note) => note.id === rememberedNoteId)?.id ??
      cached?.[0]?.id ??
      rememberedNoteId
    );
  });
  const [creating, setCreating] = useState(false);
  const [folders, setFolders] = useState<ItemFolder[]>([]);
  const [folderSel, setFolderSel] = useState<FolderSelection>(undefined);
  const [kindFilter, setKindFilter] = useState<ItemKind | undefined>(undefined);
  const [view, setView] = useState<"list" | "board">("list");
  const [newMenu, setNewMenu] = useState(false);
  const config = useSyncExternalStore(
    subscribeNotesConfig,
    loadNotesConfig,
    () => DEFAULT_NOTES_CONFIG,
  );
  const logos = useTabGroupLogos();
  const [groupColors] = useState(loadTabGroupColors);
  const [groupCustomColors] = useState(loadTabGroupCustomColors);

  const refresh = useCallback(async () => {
    try {
      const [next, nextFolders] = await Promise.all([
        loadNotes(true),
        loadItemFolders(),
      ]);
      setNotes((current) => listed(current, next));
      setFolders(nextFolders);
      setError(null);
      setSelectedId((current) => {
        const preferred = current ?? rememberedNoteId;
        if (preferred && [...next, ...unsavedNotes()].some((note) => note.id === preferred)) {
          return preferred;
        }
        return next[0]?.id ?? null;
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    window.addEventListener(NOTES_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(NOTES_CHANGED_EVENT, refresh);
  }, [refresh]);

  // Another window saved or deleted a note.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<string>("notes-changed", (event) => {
      if (event.payload === windowLabel()) return;
      invalidateNotes();
      void refresh();
    })
      .then((off) => {
        if (disposed) off();
        else unlisten = off;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [refresh]);

  // Project items are Markdown files: sync on open and on window focus, and
  // refresh when the backend imported an outside edit (item-files-changed).
  useEffect(() => {
    const sync = () => void invoke("item_files_sync", {}).catch(() => {});
    sync();
    window.addEventListener("focus", sync);
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen("item-files-changed", () => {
      invalidateNotes();
      void refresh();
    })
      .then((off) => {
        if (disposed) off();
        else unlisten = off;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      window.removeEventListener("focus", sync);
      unlisten?.();
    };
  }, [refresh]);

  useEffect(() => {
    rememberedNoteId = selectedId;
  }, [selectedId]);

  useEffect(() => {
    if (!focus || focus.token === handledFocusToken) return;
    handledFocusToken = focus.token;
    if (focus.board) setView("board");
    const itemId = focus.itemId;
    if (itemId) {
      // Show it whatever the filters were, and load it: it may be brand new.
      setQuery("");
      setKindFilter(undefined);
      setFolderSel(undefined);
      rememberedNoteId = itemId;
      setSelectedId(itemId);
      invalidateNotes();
      void refresh();
    }
  }, [focus?.token]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  const scoped = useMemo(
    () =>
      scopeProject
        ? notes.filter((note) => inProjectScope(itemProject(note), scopeProject))
        : notes,
    [notes, scopeProject],
  );

  const folderIds = useMemo(
    () =>
      folderSel === undefined || folderSel === null
        ? folderSel
        : folderSubtreeIds(folders, folderSel),
    [folderSel, folders],
  );
  const inView = useMemo(
    () =>
      scoped.filter((note) => {
        const item = asItem(note);
        if (kindFilter && item.kind !== kindFilter) return false;
        if (folderIds === null) return !item.folderId;
        if (folderIds) return !!item.folderId && folderIds.has(item.folderId);
        return true;
      }),
    [scoped, kindFilter, folderIds],
  );
  const folderCounts = useMemo(() => {
    const counts = new Map<string | null, number>();
    for (const note of scoped) {
      if (kindFilter && (note.kind ?? "note") !== kindFilter) continue;
      const key = note.folderId ?? null;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [scoped, kindFilter]);
  const fired = useMemo(
    () => scoped.filter((note) => reminderFired(note)),
    [scoped],
  );

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return inView;
    return inView.filter((note) => {
      const project = noteSourceProject(itemProject(note))?.toLowerCase() ?? "";
      return (
        note.title.toLowerCase().includes(needle) ||
        note.body.toLowerCase().includes(needle) ||
        note.slug.toLowerCase().includes(needle) ||
        note.tags.some((tag) => tag.includes(needle.replace(/^#/, ""))) ||
        project.includes(needle)
      );
    });
  }, [inView, query]);

  // A note from another project stays remembered, but a scoped list opens on
  // its own first note instead.
  const selected =
    visible.find((note) => note.id === selectedId) ??
    scoped.find((note) => note.id === selectedId) ??
    (scopeProject ? (visible[0] ?? null) : null);

  const onCreate = async (kind: ItemKind = "note") => {
    if (creating) return;
    setCreating(true);
    setNewMenu(false);
    try {
      const project = cwd && looksLikeProject(cwd) ? cwd : undefined;
      // A blank title marks the note's generated slug as pending.
      const note = await createNote({
        title: "",
        body: "",
        ...(project ? { sourceCwd: project } : {}),
        ...(kind !== "note"
          ? {
              kind,
              ...(project ? { projectPath: project } : {}),
              ...(kind === "ticket" && defaultStatusId(config)
                ? { status: defaultStatusId(config)! }
                : {}),
            }
          : {}),
        ...(typeof folderSel === "string" ? { folderId: folderSel } : {}),
      });
      const next = await loadNotes(true);
      setNotes((current) => listed(current, next));
      setSelectedId(note.id);
      setQuery("");
      if (kindFilter && kindFilter !== kind) setKindFilter(undefined);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const onSaved = (note: Note) => {
    setNotes((current) => {
      const next = current.map((item) => (item.id === note.id ? note : item));
      next.sort(
        (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
      );
      return next;
    });
  };

  /** False when the note is still there. */
  const onDelete = async (id: string, updatedAt: number): Promise<boolean> => {
    try {
      await deleteNote(id, updatedAt);
    } catch (err: unknown) {
      if (err instanceof NoteChanged) {
        const next = await loadNotes(true).catch(() => null);
        if (next) setNotes((current) => listed(current, next));
        const now = next?.find((note) => note.id === id);
        if (now) {
          return (await askDelete(now, "It changed meanwhile, and is shown as it is now. ")) && onDelete(id, now.updatedAt);
        }
      }
      setError(err instanceof Error ? err.message : String(err));
      return false;
    }
    dropNote(id);
    try {
      const next = await loadNotes(true);
      setNotes((current) => listed(current, next));
      setSelectedId((current) => {
        if (current !== id) return current;
        return next[0]?.id ?? null;
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
    return true;
  };

  const onAddToChat = (note: Note) => {
    requestAddNoteToChat(note);
    onClose();
  };

  useEffect(() => onNoteSaved((note) => onSaved(note)), []);

  /** Saves item fields in order with any editor save for the same item. */
  const patchItem = useCallback((note: Note, patch: ItemPatch): void => {
    patchNote(note, patch).then(
      () => setError(null),
      (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
    );
  }, []);

  const onFolderCreate = async (name: string, parentId?: string) => {
    try {
      const saved = await saveItemFolder({
        id: crypto.randomUUID(),
        name,
        parentId: parentId ?? null,
        ...(scopeProject ? { projectPath: scopeProject } : {}),
      });
      setFolders(await loadItemFolders());
      setFolderSel(saved.id);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const onFolderSave = async (folder: ItemFolderSave) => {
    try {
      await saveItemFolder(folder);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setFolders(await loadItemFolders());
  };

  const onFolderDelete = async (folder: ItemFolder) => {
    const inside = [...folderSubtreeIds(folders, folder.id)];
    const count = notes.filter(
      (note) => note.folderId && inside.includes(note.folderId),
    ).length;
    const confirmed = await ask(
      `Delete the folder "${folder.name}"? Its ${count === 1 ? "item" : "items"} and sub-folders move up to ${folder.parentId ? "its parent folder" : "the top level"}; nothing else is deleted.`,
      { title: "Ante Desktop", kind: "warning" },
    );
    if (!confirmed) return;
    try {
      await deleteItemFolder(folder.id);
      setFolderSel((current) =>
        typeof current === "string" && inside.includes(current)
          ? (folder.parentId ?? undefined)
          : current,
      );
      setFolders(await loadItemFolders());
      const next = await loadNotes(true);
      setNotes((current) => listed(current, next));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const onDropItem = (id: string, folderId: string | null) => {
    const note = notes.find((entry) => entry.id === id);
    if (!note || (note.folderId ?? null) === folderId) return;
    patchItem(note, { folderId });
  };

  const onBoardMove = (item: Item, statusId: string | null, order: number) => {
    const closed = config.statuses.find((s) => s.id === statusId)?.closed ?? false;
    patchItem(item, { status: statusId, done: closed, order });
  };

  const list = (
    <div
      ref={resize.setPaneRef}
      className="relative flex h-full min-h-0 shrink-0 flex-col border-r border-stroke"
    >
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-stroke px-2">
        <div className="relative flex h-7 min-w-0 flex-1 items-center">
          <Search className="pointer-events-none absolute left-2 size-3 shrink-0 opacity-50" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter notes"
            aria-label="Filter notes"
            spellCheck={false}
            autoComplete="off"
            className="h-7 w-full rounded-md bg-transparent pl-7 pr-2 text-[12px] text-content outline-none placeholder:text-content/40"
          />
        </div>
        <AskAnteButton
          focus={
            selected
              ? { kind: "note", id: selected.id, title: selected.title }
              : undefined
          }
        />
        <button
          type="button"
          title="New note"
          aria-label="New note"
          disabled={creating}
          onClick={() => void onCreate()}
          className="grid size-6 shrink-0 place-items-center rounded-md text-content/45 hover:bg-content/10 hover:text-content disabled:opacity-40"
        >
          {creating ? (
            <LoaderCircle
              className="size-3.5 animate-spin"
              strokeWidth={1.75}
            />
          ) : (
            <Plus className="size-3.5" strokeWidth={1.75} />
          )}
        </button>
        <div className="relative">
          <button
            type="button"
            title="New to-do or ticket"
            aria-label="New to-do or ticket"
            aria-haspopup="menu"
            aria-expanded={newMenu}
            onClick={() => setNewMenu((open) => !open)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && newMenu) {
                event.preventDefault();
                event.stopPropagation();
                setNewMenu(false);
              }
            }}
            className="grid size-6 shrink-0 place-items-center rounded-md text-content/45 hover:bg-content/10 hover:text-content"
          >
            <ChevronDown className="size-3.5" strokeWidth={1.75} />
          </button>
          {newMenu ? (
            <div
              role="menu"
              className="absolute right-0 top-7 z-30 flex w-32 flex-col rounded-md border border-stroke bg-background-base p-1 shadow-lg"
            >
              {(["note", "todo", "ticket"] as ItemKind[]).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  role="menuitem"
                  autoFocus={kind === "note"}
                  onClick={() => void onCreate(kind)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setNewMenu(false);
                    }
                  }}
                  className="h-7 rounded px-2 text-left text-[12px] text-content/80 hover:bg-content/10 hover:text-content"
                >
                  New {ITEM_KIND_LABEL[kind].toLowerCase()}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>
      <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-stroke px-2" role="group" aria-label="Filter by kind">
        {KIND_FILTERS.map((entry) => (
          <button
            key={entry.label}
            type="button"
            aria-pressed={kindFilter === entry.kind}
            onClick={() => setKindFilter(entry.kind)}
            className={`h-6 rounded-md px-2 text-[11px] ${
              kindFilter === entry.kind
                ? "bg-content/12 text-content"
                : "text-content/50 hover:bg-content/8 hover:text-content"
            }`}
          >
            {entry.label}
          </button>
        ))}
        <span className="flex-1" />
        <button
          type="button"
          aria-pressed={view === "board"}
          title="Board of tickets by status"
          onClick={() => setView((current) => (current === "board" ? "list" : "board"))}
          className={`h-6 rounded-md px-2 text-[11px] ${
            view === "board"
              ? "bg-content/12 text-content"
              : "text-content/50 hover:bg-content/8 hover:text-content"
          }`}
        >
          Board
        </button>
      </div>
      {fired.length > 0 ? (
        <ul aria-label="Reminders due" className="flex max-h-40 shrink-0 flex-col gap-2 overflow-y-auto border-b border-stroke px-3 py-2">
          {fired.map((note) => (
            <li key={note.id} className="flex flex-col gap-1">
              <button
                type="button"
                onClick={() => setSelectedId(note.id)}
                className="truncate text-left text-[12px] text-content hover:underline"
              >
                {note.title}
              </button>
              <SnoozeRow
                onSnooze={(choice) => patchItem(note, { remindAt: snoozeUntil(choice) })}
                onDismiss={() => patchItem(note, { remindAt: null })}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <div className="max-h-52 shrink-0 overflow-y-auto border-b border-stroke">
        <FolderTree
          folders={folders}
          total={scoped.filter((note) => !kindFilter || (note.kind ?? "note") === kindFilter).length}
          counts={folderCounts}
          selected={folderSel}
          onSelect={setFolderSel}
          onCreate={onFolderCreate}
          onSave={onFolderSave}
          onDelete={onFolderDelete}
          onDropItem={onDropItem}
        />
      </div>
      <div
        ref={listLock}
        className="min-h-0 flex-1 overflow-y-auto overscroll-none"
      >
        {error && notes.length > 0 ? (
          <p role="alert" className="px-3 py-2 text-[12px] text-red-400/90">
            {error}
          </p>
        ) : null}
        {error && notes.length === 0 ? (
          <p className="px-3 py-2 text-[12px] text-content/50">{error}</p>
        ) : loading && notes.length === 0 ? (
          <div className="flex justify-center py-10 text-content/40">
            <LoaderCircle className="size-4 animate-spin" strokeWidth={1.75} />
          </div>
        ) : visible.length === 0 ? (
          <p className="px-3 py-2 text-[12px] text-content/50">
            {query.trim()
              ? "No matching notes"
              : "No notes yet. Save a turn from the transcript, or create one here."}
          </p>
        ) : (
          <ul className="flex flex-col gap-0.5 p-1.5">
            {visible.map((note) => (
              <li key={note.id}>
                <NoteCard
                  note={note}
                  active={selected?.id === note.id}
                  config={config}
                  logos={logos}
                  colors={groupColors}
                  customColors={groupCustomColors}
                  onSelect={() => setSelectedId(note.id)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize notes list"
        className={`absolute inset-y-0 -right-px z-10 w-1.5 cursor-col-resize touch-none ${
          resize.dragging ? "bg-content/15" : "hover:bg-content/10"
        }`}
        onPointerDown={resize.onPointerDown}
        onDoubleClick={resize.onDoubleClick}
      />
    </div>
  );

  return (
    <div
      role="region"
      aria-label="Notes"
      data-app-notes
      className="flex min-h-0 min-w-0 flex-1 flex-col text-content"
    >
      {!tabbed ? (
        <div
          data-app-view-header
          className="flex h-10 shrink-0 select-none items-center border-b border-stroke"
          data-tauri-drag-region="deep"
        >
          {IS_MAC && compactRail ? <div className="w-4 shrink-0" /> : null}
          {IS_MAC && !besideRail ? <div className="w-[78px] shrink-0" /> : null}
          {besideRail ? null : (
            <OverlayNav onBack={onClose} onToggleSidebar={onToggleSidebar} />
          )}
          <div className="flex min-w-0 flex-1 items-center gap-2 px-3 text-[13px]">
            <File
              className="size-3.5 shrink-0 text-content/45"
              strokeWidth={1.75}
            />
            <span className="min-w-0 truncate text-content">Notes</span>
          </div>
          {IS_MAC ? null : <WindowControls />}
        </div>
      ) : null}
      <div className="flex min-h-0 min-w-0 flex-1">
        {list}
        {view === "board" ? (
          <ItemBoard
            items={visible.map(asItem).filter((item) => item.kind === "ticket")}
            config={config}
            selectedId={selected?.id ?? null}
            onSelect={setSelectedId}
            onMove={onBoardMove}
            onPriority={(item, priorityId) => patchItem(item, { priority: priorityId })}
            onDelete={(item) =>
              void askDelete(item).then((confirmed) => (confirmed ? void onDelete(item.id, item.updatedAt) : undefined))
            }
          />
        ) : null}
        <div
          className={`flex min-h-0 min-w-0 ${view === "board" ? "w-[460px] shrink-0 border-l border-stroke" : "flex-1"}`}
        >
          <NoteDetail
            note={selected}
            recents={recents}
            activeCwd={cwd}
            config={config}
            folders={folders}
            onPatch={patchItem}
            onMade={(note) => {
              setSelectedId(note.id);
              void refresh();
            }}
            onDelete={onDelete}
            onAddToChat={onAddToChat}
          />
        </div>
      </div>
    </div>
  );
}

const askDelete = (note: Pick<Note, "title">, why = ""): Promise<boolean> =>
  askFirst(`${why}Delete "${note.title || "Untitled"}"? This cannot be undone.`);

type ProjectMarks = {
  logos: Record<string, string>;
  colors: Record<string, number>;
  customColors: Record<string, string>;
};

function NoteProjectMark({
  cwd,
  logos,
  colors,
  customColors,
}: { cwd: string } & ProjectMarks) {
  const project = projectName(cwd);
  const key = projectKey(cwd);
  const logoPath = resolveTabGroupLogo(key, logos);
  const mascotColor = resolveTabGroupColor(key, colors, customColors, project);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {logoPath ? (
        <ProjectLogoIcon
          path={logoPath}
          className="size-3.5 shrink-0 rounded-sm"
          imageClassName="size-3.5"
        />
      ) : (
        <ProjectMascot
          project={project}
          color={mascotColor}
          className="size-3 shrink-0"
        />
      )}
      <span className="min-w-0 truncate">{project}</span>
    </span>
  );
}

function NoteDetailTab({
  label,
  selected,
  onSelect,
}: {
  label: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onSelect}
      className={`relative flex h-9 items-center text-[12px] leading-none ${
        selected ? "text-content" : "text-content/50 hover:text-content"
      }`}
    >
      {label}
      {selected ? (
        <span className="absolute inset-x-0 bottom-0 h-0.5 bg-content" />
      ) : null}
    </button>
  );
}

function NoteCard({
  note,
  active,
  config,
  logos,
  colors,
  customColors,
  onSelect,
}: {
  note: Note;
  active: boolean;
  config: NotesConfig;
  onSelect: () => void;
} & ProjectMarks) {
  const kind = note.kind ?? "note";
  const status = config.statuses.find((s) => s.id === note.status);
  const progress = checklistProgress(note);
  const preview = notePreview(note.body, note.title);
  const project = noteSourceProject(itemProject(note));
  const time = formatRelativeTime(new Date(note.updatedAt).toISOString());
  const hint = [note.title, project].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      title={hint}
      aria-current={active ? "true" : undefined}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData(ITEM_DRAG_TYPE, note.id);
        event.dataTransfer.effectAllowed = "move";
      }}
      onClick={onSelect}
      className={`flex w-full flex-col rounded-md border px-2.5 py-2 text-left ${
        active
          ? "border-transparent bg-selection text-content"
          : "border-transparent text-content/80 hover:bg-content/5 hover:text-content"
      }`}
    >
      <span className="flex items-center gap-2">
        {project && itemProject(note) ? (
          <span className="min-w-0 flex-1 text-[11px] text-content/50">
            <NoteProjectMark
              cwd={itemProject(note)!}
              logos={logos}
              colors={colors}
              customColors={customColors}
            />
          </span>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        {time ? (
          <span className="shrink-0 text-[11px] tabular-nums text-content/45">
            {time}
          </span>
        ) : null}
      </span>
      <span
        className={`mt-1 flex items-center gap-1.5 text-[13px] font-semibold leading-snug text-content ${
          note.done ? "text-content/45 line-through" : ""
        }`}
      >
        {kind === "ticket" ? <StatusDot color={status?.color} /> : null}
        {kind === "todo" ? (
          <span aria-hidden className="text-[11px] text-content/45">
            {note.done ? "☑" : "☐"}
          </span>
        ) : null}
        <span className="line-clamp-1 min-w-0">{note.title}</span>
        {progress.total ? (
          <span className="shrink-0 text-[10px] font-normal tabular-nums text-content/45">
            {progress.done}/{progress.total}
          </span>
        ) : null}
      </span>
      {preview ? (
        <span className="mt-1 line-clamp-1 text-[12px] leading-snug text-content/45">
          {preview}
        </span>
      ) : null}
      {note.tags.length > 0 ? (
        <span className="mt-1.5 flex min-w-0 items-center gap-1 overflow-hidden">
          {note.tags.slice(0, 3).map((tag) => (
            <span
              key={tag}
              className="max-w-24 truncate rounded bg-content/8 px-1.5 py-0.5 text-[10px] leading-none text-content/55"
            >
              #{tag}
            </span>
          ))}
          {note.tags.length > 3 ? (
            <span className="shrink-0 text-[10px] text-content/40">
              +{note.tags.length - 3}
            </span>
          ) : null}
        </span>
      ) : null}
    </button>
  );
}

type ItemEditorProps = {
  config: NotesConfig;
  folders: ItemFolder[];
  onPatch: (note: Note, patch: ItemPatch) => void;
};

function NoteDetail({
  note,
  recents,
  activeCwd,
  config,
  folders,
  onPatch,
  onMade,
  onDelete,
  onAddToChat,
}: {
  note: Note | null;
  recents: RecentProject[];
  activeCwd?: string;
  onMade: (note: Note) => void;
  onDelete: (id: string, updatedAt: number) => Promise<boolean>;
  onAddToChat: (note: Note) => void;
} & ItemEditorProps) {
  if (!note) {
    return (
      <div className="flex h-full min-w-0 flex-1 flex-col items-center justify-center px-6 text-center">
        <File className="mb-3 size-6 text-content/30" strokeWidth={1.75} />
        <p className="text-[13px] text-content/45">Select a note</p>
      </div>
    );
  }
  return (
    <NoteEditor
      key={note.id}
      note={note}
      recents={recents}
      activeCwd={activeCwd}
      config={config}
      folders={folders}
      onPatch={onPatch}
      onMade={onMade}
      onDelete={onDelete}
      onAddToChat={onAddToChat}
    />
  );
}

function NoteEditor({
  note: shown,
  recents,
  activeCwd,
  config,
  folders,
  onPatch,
  onMade,
  onDelete,
  onAddToChat,
}: {
  note: Note;
  recents: RecentProject[];
  activeCwd?: string;
  onMade: (note: Note) => void;
  onDelete: (id: string, updatedAt: number) => Promise<boolean>;
  onAddToChat: (note: Note) => void;
} & ItemEditorProps) {
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const blank = !shown.body.trim() && shown.title === "Untitled";
  const [mode, setMode] = useMarkdownMode(shown.id);
  const draft = useSyncExternalStore(subscribeNoteDrafts, () => noteDraft(shown.id));
  const note = draft && draft.note.updatedAt >= shown.updatedAt ? draft.note : shown;
  const edits = draft?.edits;
  const title = edits?.title?.value ?? note.title;
  const body = edits?.body?.value ?? note.body;
  const tags = edits?.tags?.value ?? note.tags;
  const sourceCwd = draft?.project ?? itemProject(note);
  const failure = draft?.importFailure ?? draft?.failure;
  const saveError = failure === undefined ? null : failure instanceof Error ? failure.message : String(failure);
  const [imageDrag, setImageDrag] = useState(false);
  const imageBusy = !!draft?.importing;
  const bodyRef = useRef(body);
  const dropZoneRef = useRef<HTMLDivElement>(null);
  const titleFieldRef = useRef<HTMLInputElement>(null);
  const sourceFieldRef = useRef<HTMLTextAreaElement>(null);
  const lastDropAt = useRef(0);
  bodyRef.current = body;
  const time = formatRelativeTime(new Date(note.updatedAt).toISOString());

  useEffect(() => {
    if (blank) setMode("source");
    // New untitled notes open in source so typing isn't behind the preview.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => openNote(shown), [shown.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => noteSeen(shown), [shown]);

  const insertionRange = useCallback(() => {
    const field = sourceFieldRef.current;
    if (!field) {
      const end = bodyRef.current.length;
      return { start: end, end };
    }
    return {
      start: field.selectionStart,
      end: field.selectionEnd,
    };
  }, []);

  const addDroppedImages = useCallback(
    async (
      load: () => Promise<NoteImageAsset[]>,
      range: { start: number; end: number },
    ) => {
      setImageDrag(false);
      const began = bodyRef.current;
      const place = holdPlace(note.id, range);
      try {
        const images = await load();
        const untouched = bodyRef.current === began;
        let cursor = 0;
        // The field has the new text when this returns, so no key can fall between the text and its cursor.
        flushSync(() => {
          cursor = place.insert((body, start, end) => insertNoteImagesMarkdown(body, start, end, images));
        });
        const field = sourceFieldRef.current;
        const now = document.activeElement;
        // Not when the person went on writing here or somewhere else.
        if (field && untouched && (!now || now === document.body || now === field)) {
          field.focus();
          field.setSelectionRange(cursor, cursor);
        }
        place.release();
      } catch (err: unknown) {
        place.release(err);
      }
    },
    [note.id],
  );

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    const toClientPoint = (x: number, y: number) => {
      const scale = window.devicePixelRatio || 1;
      if (scale !== 1 && (x > window.innerWidth || y > window.innerHeight)) {
        return { x: x / scale, y: y / scale };
      }
      return { x, y };
    };
    const overDropZone = (x: number, y: number) => {
      const zone = dropZoneRef.current;
      if (!zone) return false;
      const point = toClientPoint(x, y);
      const rect = zone.getBoundingClientRect();
      return (
        point.x >= rect.left &&
        point.x <= rect.right &&
        point.y >= rect.top &&
        point.y <= rect.bottom
      );
    };

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "leave") {
          setImageDrag(false);
          return;
        }
        const { x, y } = event.payload.position;
        const over = overDropZone(x, y);
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setImageDrag(over);
          return;
        }
        if (event.payload.type !== "drop") return;
        setImageDrag(false);
        if (!over || Date.now() - lastDropAt.current < 250) return;
        lastDropAt.current = Date.now();
        const range = insertionRange();
        const paths = event.payload.paths;
        void addDroppedImages(
          () => saveNoteImagesFromPaths(note.id, paths),
          range,
        );
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [addDroppedImages, insertionRange, note.id]);

  const onTitleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    event.currentTarget.blur();
  };

  const canAddToChat = Boolean(body.trim());
  const written: Note = {
    ...note,
    title: title.trim() || noteTitle(body),
    body,
    tags,
    sourceCwd,
  };

  return (
    <div
      ref={lockOverscroll}
      className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-none"
    >
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 px-8 py-8">
        <header className="flex flex-col gap-3">
          <div className="flex min-w-0 items-center gap-2 text-[12px] text-content/50">
            <File className="size-3.5 shrink-0" strokeWidth={1.75} />
            <span>{ITEM_KIND_LABEL[note.kind ?? "note"]}</span>
            {note.slug ? (
              <span className="min-w-0 truncate">{note.slug}</span>
            ) : null}
            <SearchableProjectPicker
              cwd={sourceCwd ?? "~"}
              recents={recents}
              mode="move"
              railCwd={activeCwd}
              buttonClassName="px-1.5"
              onSelectProject={(path) => void moveNote(note.id, path)}
            />
          </div>
          <input
            ref={titleFieldRef}
            value={title}
            onFocus={() => typeNoteTitle(note.id)}
            onChange={(event) => editNote(note.id, { title: event.target.value })}
            onBlur={() => void finishNoteTitle(note.id)}
            onKeyDown={onTitleKeyDown}
            aria-label="Note title"
            className="w-full border-0 bg-transparent p-0 text-[20px] font-semibold leading-tight text-content outline-none placeholder:text-content/35"
            placeholder="Untitled"
          />
          {time ? (
            <div className="text-[12px] text-content/50">Updated {time}</div>
          ) : null}
          {fieldVisible(config, note.kind ?? "note", "tags") ? (
            <NoteTagsEditor
              value={draft?.tag ?? ""}
              onType={(tag) => typeTag(note.id, tag)}
              onAdd={() => finishTag(note.id)}
              tags={tags}
              onChange={(next) => editNote(note.id, { tags: next })}
            />
          ) : null}
          <ItemMeta
            item={note}
            config={config}
            folders={folders}
            onPatch={(patch) => onPatch(note, patch)}
          />
          <ItemFileRow note={note} />
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={!canAddToChat}
              onClick={() => onAddToChat(written)}
              className="inline-flex items-center gap-1 rounded-md bg-content px-3 h-6.5 text-[12px] text-background-base hover:bg-content/80 disabled:cursor-default disabled:opacity-40"
            >
              Add to chat
            </button>
            <button
              type="button"
              onClick={() =>
                void removeNote(note, () => askDelete(note), (updatedAt) => onDelete(note.id, updatedAt))
              }
              className="inline-flex items-center gap-1.5 rounded-md px-3 h-7 text-[12px] text-content/70 hover:bg-content/10 hover:text-red-400"
            >
              <Trash2 className="size-3.5" strokeWidth={1.75} />
              Delete
            </button>
          </div>
          {saveError ? (
            <div
              role="alert"
              className="flex items-center gap-2 text-[12px] text-red-400/90"
            >
              <span>Could not save note: {saveError}</span>
              <button
                type="button"
                onClick={() => {
                  clearImportFailure(note.id);
                  void retryNote(note.id);
                }}
                className="shrink-0 underline hover:no-underline"
              >
                Retry
              </button>
            </div>
          ) : null}
          {draft?.gone || draft?.conflicts.length ? (
            <NoteDisagreement draft={draft} onMade={onMade} />
          ) : null}
        </header>
        <div
          role="tablist"
          aria-label="Note sections"
          className="flex h-9 items-stretch gap-4 border-b border-stroke"
        >
          <NoteDetailTab
            label="Preview"
            selected={mode === "preview"}
            onSelect={() => setMode("preview")}
          />
          <NoteDetailTab
            label="Source"
            selected={mode === "source"}
            onSelect={() => setMode("source")}
          />
        </div>
        <div
          ref={dropZoneRef}
          aria-busy={imageBusy}
          className={`relative min-h-[448px] rounded-lg border transition-colors ${
            imageDrag ? "border-accent/60 bg-accent/5" : "border-transparent"
          }`}
          onDragOver={(event: ReactDragEvent<HTMLDivElement>) => {
            if (!hasDroppedFiles(event.dataTransfer)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            setImageDrag(true);
          }}
          onDragLeave={(event: ReactDragEvent<HTMLDivElement>) => {
            const next = event.relatedTarget as Node | null;
            if (next && event.currentTarget.contains(next)) return;
            setImageDrag(false);
          }}
          onDrop={(event: ReactDragEvent<HTMLDivElement>) => {
            if (!hasDroppedFiles(event.dataTransfer)) return;
            event.preventDefault();
            setImageDrag(false);
            if (Date.now() - lastDropAt.current < 250) return;
            lastDropAt.current = Date.now();
            const files = [...event.dataTransfer.files];
            if (files.length === 0) return;
            const range = insertionRange();
            void addDroppedImages(
              () => saveNoteImagesFromFiles(note.id, files),
              range,
            );
          }}
        >
          {imageDrag || imageBusy ? (
            <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-lg bg-background-base/80 text-[12px] text-content/70 backdrop-blur-sm">
              {imageBusy ? "Adding images…" : "Drop images here"}
            </div>
          ) : null}
          {mode === "source" ? (
            <MarkdownSourceEditor
              textareaRef={sourceFieldRef}
              autoFocus={blank}
              value={body}
              onChange={(next) => editNote(note.id, { body: next })}
            />
          ) : body.trim() ? (
            <AgentMarkdown text={body} cwd={sourceCwd} hardBreaks />
          ) : (
            <p className="text-[13px] text-content/45">No description</p>
          )}
        </div>
      </div>
    </div>
  );
}

const FIELD_LABEL = { title: "title", body: "text", tags: "tags" } as const;

/** Both wrote in the same place. Neither text goes away before the person says which one stays. */
function NoteDisagreement({ draft, onMade }: { draft: NoteDraft; onMade: (note: Note) => void }) {
  const { note, conflicts, gone } = draft;
  const [busy, setBusy] = useState(false);
  const button = "shrink-0 rounded-md border border-content/15 px-2 h-6 hover:bg-content/8 disabled:opacity-40";
  return (
    <div role="alert" className="flex flex-col gap-2 rounded-lg border border-amber-400/40 p-3 text-[12px] text-content/80">
      <span>
        {gone
          ? "This note was deleted elsewhere while you were editing it. Your text is still here."
          : `The ${conflicts.map((field) => FIELD_LABEL[field]).join(" and the ")} of this note changed elsewhere while you were editing. Yours is shown below and is not saved.`}
      </span>
      {conflicts.map((field) => (
        <details key={field}>
          <summary className="cursor-default">Show the other {FIELD_LABEL[field]}</summary>
          <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-content/5 p-2 select-text">
            {field === "tags" ? note.tags.map((tag) => `#${tag}`).join(" ") : note[field]}
          </pre>
        </details>
      ))}
      <div className="flex gap-2">
        <button type="button" className={button} onClick={() => void askFirst(gone ? "Discard your text? The note is gone, so this can’t be undone." : "Use the other version? What you wrote in the same place is lost.", gone ? "Discard" : "Use theirs").then((yes) => yes && takeTheirNote(note.id, { conflicts, gone }))}>
          {gone ? "Discard mine" : "Use theirs"}
        </button>
        <button
          type="button"
          disabled={busy}
          className={button}
          onClick={() => {
            setBusy(true);
            void keepMyNote(note.id)
              .then((made) => made && onMade(made))
              .finally(() => setBusy(false));
          }}
        >
          {gone ? "Save as a new note" : "Keep mine"}
        </button>
      </div>
    </div>
  );
}

function NoteTagsEditor({
  value,
  onType,
  onAdd,
  tags,
  onChange,
}: {
  value: string;
  onType: (value: string) => void;
  onAdd: () => void;
  tags: string[];
  onChange: (tags: string[]) => void;
}) {
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-1.5"
      aria-label="Tags"
    >
      <span className="mr-0.5 text-[11px] text-content/45">Tags</span>
      {tags.map((tag) => (
        <span
          key={tag}
          className="inline-flex h-6 max-w-48 items-center gap-1 rounded-md bg-content/8 pl-2 pr-1 text-[11px] text-content/70"
        >
          <span className="truncate">#{tag}</span>
          <button
            type="button"
            title={`Remove #${tag}`}
            aria-label={`Remove #${tag}`}
            onClick={() => onChange(tags.filter((item) => item !== tag))}
            className="grid size-4 shrink-0 place-items-center rounded text-content/40 hover:bg-content/10 hover:text-content"
          >
            <X className="size-2.5" strokeWidth={1.75} />
          </button>
        </span>
      ))}
      {tags.length < MAX_NOTE_TAGS ? (
        <input
          value={value}
          onChange={(event) => {
            const next = event.target.value;
            onType(next.replace(/,$/, ""));
            if (next.endsWith(",")) onAdd();
          }}
          onBlur={onAdd}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === ",") {
              event.preventDefault();
              onAdd();
              return;
            }
            if (event.key === "Backspace" && !value && tags.length > 0) {
              onChange(tags.slice(0, -1));
            }
          }}
          aria-label="Add note tag"
          placeholder="Add tag…"
          spellCheck={false}
          autoComplete="off"
          className="h-6 min-w-20 flex-1 border-0 bg-transparent px-1 text-[11px] text-content outline-none placeholder:text-content/35"
        />
      ) : null}
    </div>
  );
}

function hasDroppedFiles(data: DataTransfer | null): data is DataTransfer {
  if (!data) return false;
  return [...data.types].some(
    (type) => type === "Files" || type === "application/x-moz-file",
  );
}
