import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { setGrabbing, suppressTextSelection } from "../../../shared/lib/drag";
import { MoreHorizontal } from "../../../shared/ui/icons";
import { ExplorerMenu, type ExplorerMenuItem } from "../../files/ui/ExplorerMenu";
import { checklistProgress, orderBetween, sortColumn, type Item } from "../items";
import type { NotesConfig } from "../notesConfig";
import { StatusDot } from "./ItemMeta";

const NO_STATUS = "__none__";
const DRAG_THRESHOLD = 4;
const EDGE = 48;
const MAX_SCROLL = 18;

type Props = {
  items: Item[];
  config: NotesConfig;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** Dropping or keyboard-moving a card. `statusId` is null for "No status". */
  onMove: (item: Item, statusId: string | null, order: number) => void;
  onPriority?: (item: Item, priorityId: string | null) => void;
  onDelete?: (item: Item) => void;
};

type DragTarget = { column: string; beforeId: string | null };
type DragState = { id: string; target: DragTarget };
type MenuState = { item: Item; x: number; y: number } | { item: Item; anchor: HTMLElement };

/**
 * Tickets as columns by status. Drag a card (pointer), use Alt+Arrow keys, or
 * the card menu (right-click or the ⋯ button) to move it.
 */
export function ItemBoard({ items, config, selectedId, onSelect, onMove, onPriority, onDelete }: Props) {
  const [drag, setDrag] = useState<DragState | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const boardRef = useRef<HTMLDivElement>(null);
  const columnNodes = useRef(new Map<string, HTMLElement>());
  const listNodes = useRef(new Map<string, HTMLElement>());
  const cardNodes = useRef(new Map<string, HTMLElement>());
  const suppressClickUntil = useRef(0);
  const pendingFocus = useRef<string | null>(null);
  const cleanup = useRef<(() => void) | null>(null);

  const known = new Set(config.statuses.map((s) => s.id));
  const columns = [
    ...(items.some((i) => !i.status || !known.has(i.status))
      ? [{ id: NO_STATUS, name: "No status", color: undefined as string | undefined }]
      : []),
    ...config.statuses.map((s) => ({ id: s.id, name: s.name, color: s.color as string | undefined })),
  ];
  const columnOf = (item: Item) =>
    item.status && known.has(item.status) ? item.status : NO_STATUS;
  const cards = (id: string) => sortColumn(items.filter((i) => columnOf(i) === id));
  const toStatus = (id: string) => (id === NO_STATUS ? null : id);
  const columnName = (id: string) => columns.find((c) => c.id === id)?.name ?? id;

  const latest = useRef({ items, columns, cards, onMove });
  useLayoutEffect(() => {
    latest.current = { items, columns, cards, onMove };
  });
  useEffect(() => () => cleanup.current?.(), []);

  // Keyboard moves re-parent the card; give focus back to it.
  useEffect(() => {
    const id = pendingFocus.current;
    if (!id) return;
    pendingFocus.current = null;
    cardNodes.current.get(id)?.focus();
  });

  /** Move a card, optionally before another, and announce where it landed. */
  const place = (item: Item, columnId: string, beforeId: string | null, refocus = false) => {
    const list = cards(columnId);
    const order = orderBetween(list, beforeId, item.id);
    const rest = list.filter((i) => i.id !== item.id);
    const index = beforeId ? rest.findIndex((i) => i.id === beforeId) : -1;
    const position = (index < 0 ? rest.length : index) + 1;
    if (refocus) pendingFocus.current = item.id;
    onMove(item, toStatus(columnId), order);
    setAnnouncement(
      `${item.title} moved to ${columnName(columnId)}, position ${position} of ${rest.length + 1}`,
    );
  };

  const targetAt = (x: number, y: number, movingId: string): DragTarget | null => {
    const { columns: cols, cards: cardsOf } = latest.current;
    let best: { id: string; distance: number } | null = null;
    for (const column of cols) {
      const node = columnNodes.current.get(column.id);
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      const distance = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
      if (!best || distance < best.distance) best = { id: column.id, distance };
    }
    if (!best) return null;
    let beforeId: string | null = null;
    for (const card of cardsOf(best.id)) {
      if (card.id === movingId) continue;
      const rect = cardNodes.current.get(card.id)?.getBoundingClientRect();
      if (rect && y < rect.top + rect.height / 2) {
        beforeId = card.id;
        break;
      }
    }
    return { column: best.id, beforeId };
  };

  const onCardPointerDown = (item: Item, event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || cleanup.current) return;
    suppressClickUntil.current = 0;
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    let x = startX;
    let y = startY;
    let active = false;
    let target: DragTarget | null = null;
    let restoreSelection: (() => void) | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    const refresh = () => {
      if (!active) return;
      handle.style.transform = `translate3d(${x - startX}px, ${y - startY}px, 0)`;
      const next = targetAt(x, y, item.id);
      if (next && (next.column !== target?.column || next.beforeId !== target?.beforeId)) {
        target = next;
        setDrag({ id: item.id, target: next });
      }
    };

    /** Scroll the board sideways and the hovered column vertically near their edges. */
    const autoScroll = () => {
      const board = boardRef.current;
      if (board) {
        const rect = board.getBoundingClientRect();
        const speed = (distance: number) => Math.ceil(MAX_SCROLL * Math.min(1, (EDGE - distance) / EDGE));
        if (x < rect.left + EDGE) board.scrollLeft -= speed(Math.max(0, x - rect.left));
        else if (x > rect.right - EDGE) board.scrollLeft += speed(Math.max(0, rect.right - x));
      }
      const list = target ? listNodes.current.get(target.column) : undefined;
      if (list) {
        const rect = list.getBoundingClientRect();
        const speed = (distance: number) => Math.ceil(MAX_SCROLL * Math.min(1, (EDGE - distance) / EDGE));
        if (y < rect.top + EDGE) list.scrollTop -= speed(Math.max(0, y - rect.top));
        else if (y > rect.bottom - EDGE) list.scrollTop += speed(Math.max(0, rect.bottom - y));
      }
      refresh();
    };

    const teardown = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onCancel);
      clearInterval(timer);
      handle.style.removeProperty("transform");
      delete handle.dataset.dragging;
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
      if (restoreSelection) {
        restoreSelection();
        setGrabbing(false);
      }
      if (active) suppressClickUntil.current = performance.now() + 400;
      cleanup.current = null;
      setDrag(null);
    };

    function onMove(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return;
      x = ev.clientX;
      y = ev.clientY;
      if (!active) {
        if (Math.hypot(x - startX, y - startY) < DRAG_THRESHOLD) return;
        active = true;
        handle.setPointerCapture?.(pointerId);
        handle.dataset.dragging = "true";
        restoreSelection = suppressTextSelection();
        setGrabbing(true);
        timer = setInterval(autoScroll, 16);
      }
      refresh();
    }
    function onUp(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return;
      if (active) {
        x = ev.clientX;
        y = ev.clientY;
        const drop = targetAt(x, y, item.id) ?? target;
        teardown();
        if (drop) place(item, drop.column, drop.beforeId);
      } else teardown();
    }
    function onCancel() {
      teardown();
    }
    function onKey(ev: KeyboardEvent) {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      teardown();
    }

    cleanup.current = teardown;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onCancel);
  };

  const menuItems = (item: Item): ExplorerMenuItem[] => {
    const current = columnOf(item);
    const list = cards(current);
    const index = list.findIndex((i) => i.id === item.id);
    return [
      { kind: "item", id: "open", label: "Open" },
      { kind: "sep" },
      {
        kind: "item",
        id: "move",
        label: "Move to",
        submenu: columns.map((c) => ({
          kind: "item" as const,
          id: `move:${c.id}`,
          label: c.name,
          checked: c.id === current,
        })),
      },
      { kind: "item", id: "top", label: "Move to top", disabled: index <= 0 },
      { kind: "item", id: "bottom", label: "Move to bottom", disabled: index < 0 || index === list.length - 1 },
      { kind: "sep" },
      {
        kind: "item",
        id: "priority",
        label: "Priority",
        disabled: !onPriority,
        submenu: [
          { kind: "item" as const, id: "priority:", label: "None", checked: !item.priority },
          ...config.priorities.map((p) => ({
            kind: "item" as const,
            id: `priority:${p.id}`,
            label: p.name,
            checked: item.priority === p.id,
          })),
        ],
      },
      ...(onDelete
        ? ([{ kind: "sep" }, { kind: "item", id: "delete", label: "Delete", danger: true }] as ExplorerMenuItem[])
        : []),
    ];
  };

  const pick = (item: Item, id: string) => {
    setMenu(null);
    const current = columnOf(item);
    if (id === "open") onSelect(item.id);
    else if (id === "top") {
      const first = cards(current)[0];
      if (first && first.id !== item.id) place(item, current, first.id);
    } else if (id === "bottom") place(item, current, null);
    else if (id.startsWith("move:")) {
      const column = id.slice(5);
      if (column !== current) place(item, column, null);
    } else if (id.startsWith("priority:")) onPriority?.(item, id.slice(9) || null);
    else if (id === "delete") onDelete?.(item);
  };

  const onCardKeyDown = (item: Item, columnIndex: number, event: React.KeyboardEvent) => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      setMenu({ item, anchor: event.currentTarget as HTMLElement });
      return;
    }
    if (!event.altKey) return;
    const column = columns[columnIndex]!;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      const next = columns[columnIndex + (event.key === "ArrowRight" ? 1 : -1)];
      if (!next) return;
      event.preventDefault();
      place(item, next.id, null, true);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const list = cards(column.id);
      const index = list.findIndex((i) => i.id === item.id);
      if (event.key === "ArrowUp") {
        if (index <= 0) return;
        place(item, column.id, list[index - 1]!.id, true);
      } else {
        if (index < 0 || index >= list.length - 1) return;
        place(item, column.id, list[index + 2]?.id ?? null, true);
      }
    }
  };

  const setNode = useCallback(
    (map: React.MutableRefObject<Map<string, HTMLElement>>, id: string, node: HTMLElement | null) => {
      if (node) map.current.set(id, node);
      else map.current.delete(id);
    },
    [],
  );

  return (
    <div
      ref={boardRef}
      role="region"
      aria-label="Board"
      className="flex min-h-0 min-w-0 flex-1 gap-3 overflow-x-auto p-3"
    >
      <div role="status" aria-live="polite" className="sr-only">
        {announcement}
      </div>
      {columns.map((column, columnIndex) => {
        const list = cards(column.id);
        const dropHere = drag?.target.column === column.id;
        return (
          <section
            key={column.id}
            ref={(node) => setNode(columnNodes, column.id, node)}
            aria-label={column.name}
            data-column-id={column.id}
            data-drop-target={dropHere ? "true" : undefined}
            className={`flex w-64 shrink-0 flex-col rounded-lg border ${
              dropHere ? "border-accent/50 bg-accent/5" : "border-stroke"
            }`}
          >
            <header className="flex h-8 shrink-0 items-center gap-2 border-b border-stroke px-3 text-[12px]">
              <StatusDot color={column.color} />
              <span className="min-w-0 flex-1 truncate text-content">{column.name}</span>
              <span className="tabular-nums text-content/45">{list.length}</span>
            </header>
            <ul
              ref={(node) => setNode(listNodes, column.id, node)}
              className="flex min-h-12 flex-1 flex-col overflow-y-auto"
            >
              {list.map((item) => {
                const progress = checklistProgress(item);
                const priority = config.priorities.find((p) => p.id === item.priority);
                const lifted = drag?.id === item.id;
                const lineBefore = dropHere && drag.target.beforeId === item.id && !lifted;
                return (
                  <li
                    key={item.id}
                    className={`group relative border-b border-stroke last:border-b-0 ${lifted ? "z-20" : ""}`}
                  >
                    {lineBefore ? (
                      <span
                        data-insertion-line
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 bg-accent"
                      />
                    ) : null}
                    <button
                      type="button"
                      ref={(node) => setNode(cardNodes, item.id, node)}
                      data-card-id={item.id}
                      aria-current={selectedId === item.id ? "true" : undefined}
                      aria-haspopup="menu"
                      onPointerDown={(event) => onCardPointerDown(item, event)}
                      onClick={() => {
                        if (performance.now() < suppressClickUntil.current) return;
                        onSelect(item.id);
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        setMenu({ item, x: event.clientX, y: event.clientY });
                      }}
                      onKeyDown={(event) => onCardKeyDown(item, columnIndex, event)}
                      className={`flex w-full touch-none select-none flex-col gap-1 px-3 py-2 pr-8 text-left ${
                        lifted
                          ? "pointer-events-none cursor-grabbing bg-surface shadow-lg ring-1 ring-accent/40"
                          : selectedId === item.id
                            ? "bg-selection"
                            : "hover:bg-content/5"
                      }`}
                    >
                      <span className="line-clamp-2 text-[13px] leading-snug text-content">{item.title}</span>
                      <span className="flex min-w-0 items-center gap-2 text-[11px] text-content/50">
                        {priority ? (
                          <span className="inline-flex items-center gap-1">
                            <StatusDot color={priority.color} />
                            {priority.name}
                          </span>
                        ) : null}
                        {item.assignee ? <span className="truncate">{item.assignee === "me" ? "Me" : item.assignee}</span> : null}
                        {item.dueAt !== undefined ? (
                          <span className="tabular-nums">{new Date(item.dueAt).toLocaleDateString()}</span>
                        ) : null}
                        {progress.total ? (
                          <span className="tabular-nums">
                            {progress.done}/{progress.total}
                          </span>
                        ) : null}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Actions for ${item.title}`}
                      aria-haspopup="menu"
                      onClick={(event) => setMenu({ item, anchor: event.currentTarget })}
                      className="absolute right-1.5 top-1.5 flex size-5 items-center justify-center rounded text-content/50 opacity-0 hover:bg-content/10 hover:text-content focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
                    >
                      <MoreHorizontal className="size-3.5" />
                    </button>
                  </li>
                );
              })}
              {dropHere && drag.target.beforeId === null ? (
                <li aria-hidden="true" data-insertion-line className="pointer-events-none h-0.5 shrink-0 bg-accent" />
              ) : null}
            </ul>
          </section>
        );
      })}
      {menu ? (
        <ExplorerMenu
          {...("anchor" in menu ? { anchor: menu.anchor } : { x: menu.x, y: menu.y })}
          ariaLabel={`Actions for ${menu.item.title}`}
          items={menuItems(menu.item)}
          onPick={(id) => pick(menu.item, id)}
          onClose={() => setMenu(null)}
        />
      ) : null}
    </div>
  );
}
