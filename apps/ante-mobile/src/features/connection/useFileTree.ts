import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { FileEntry } from "@/features/workspace/types";
import { useConnection } from "./ConnectionProvider";
import { isLive, leaseFor, onHostClosed } from "./hostWrites";

/** A folder's entries once read, or why they couldn't be. */
type Folder = { entries: FileEntry[] } | { error: string };

/** A row of the tree as shown: an entry, its path from the root and its depth. */
export type TreeRow = {
  path: string;
  entry: FileEntry;
  depth: number;
  expanded: boolean;
  /** For a folder, whether its entries have been read, so it can open at once. */
  loaded: boolean;
  /** Asked to open before its entries were read; it opens once they are. */
  loading: boolean;
  error?: string;
};

/** Folders read ahead at once, under the desktop's limit on requests in flight. */
const PREFETCH = 4;

/** Each working copy's tree as last shown, so the Files page comes back as
 *  it was, open folders and all, while it reads them again. */
const lastShown = new Map<string, { host: string; folders: Map<string, Folder>; open: Set<string> }>();
onHostClosed((host) => {
  for (const [key, tree] of lastShown) {
    if (tree.host === host) lastShown.delete(key);
  }
});

/**
 * The project's files as a tree whose folders open in place.
 * Shown folders are read from the desktop a level ahead, ignored
 * ones aside, so most open at once; one asked to open before then opens when
 * its entries arrive. Each is kept, so closing and reopening it is instant; `refresh` reads every open one
 * again, as does coming back to the page. The checkout's, or a worktree's when
 * given its path; switching starts again from the top, closed.
 */
export function useFileTree(
  projectId: string,
  active: boolean,
  worktreePath?: string,
) {
  const { command, pairing } = useConnection();
  const host = pairing?.desktop.fingerprint;
  const epoch = leaseFor(host)?.epoch;
  const scope = JSON.stringify([host, epoch, projectId, worktreePath]);
  const [byPath, setFolders] = useState<Map<string, Folder>>(
    () => lastShown.get(scope)?.folders ?? new Map(),
  );
  const [open, setOpen] = useState<Set<string>>(() => lastShown.get(scope)?.open ?? new Set());
  const [opening, setOpening] = useState<Set<string>>(new Set());
  const [refreshing, setRefreshing] = useState(false);
  // A visit is distinct even when switching away and back to the same scope.
  const [visit, setVisit] = useState(() => ({ scope }));
  if (visit.scope !== scope) {
    setVisit({ scope });
    setFolders(lastShown.get(scope)?.folders ?? new Map());
    setOpen(lastShown.get(scope)?.open ?? new Set());
    setOpening(new Set());
    setRefreshing(false);
  }
  const currentVisit = useRef<{
    visit: typeof visit;
    pending: Map<string, Promise<void>>;
    refresh: number;
  } | null>(null);
  useLayoutEffect(() => {
    currentVisit.current = { visit, pending: new Map(), refresh: 0 };
    return () => { currentVisit.current = null; };
  }, [visit]);
  useEffect(() => {
    const lease = leaseFor(host);
    if (host && lease?.epoch === epoch && isLive(lease)) {
      lastShown.set(scope, { host, folders: byPath, open });
    }
  }, [scope, host, epoch, byPath, open]);

  const load = useCallback(
    (path: string): Promise<void> => {
      const current = currentVisit.current;
      if (current?.visit !== visit) return Promise.resolve();
      const lease = leaseFor(host);
      if (host && (!lease || lease.epoch !== epoch)) return Promise.resolve();
      const inFlight = current.pending.get(path);
      if (inFlight) return inFlight;
      const reading = (async () => {
        let folder: Folder;
        try {
          const value = await command<{ entries: FileEntry[] }>(
            "project.files",
            {
              projectId,
              path,
              ...(worktreePath ? { worktreePath } : {}),
            },
          );
          folder = { entries: value.entries };
        } catch (reason) {
          folder = {
            error: reason instanceof Error ? reason.message : String(reason),
          };
        }
        current.pending.delete(path);
        // Read for a scope since left; its answer doesn't belong here.
        if (currentVisit.current !== current || (host && !isLive(lease))) return;
        setFolders((current) => {
          // A failed refresh keeps what was read before.
          const previous = current.get(path);
          if ("error" in folder && previous && "entries" in previous)
            return current;
          return new Map(current).set(path, folder);
        });
      })();
      current.pending.set(path, reading);
      return reading;
    },
    [command, projectId, worktreePath, visit, host, epoch],
  );

  // The root, and every open folder again, each time the page is shown.
  const refreshAll = useCallback(
    () => Promise.all(["", ...open].map(load)).then(() => undefined),
    [load, open],
  );
  const refreshOnShow = useEffectEvent(() => void refreshAll());
  useEffect(() => {
    if (active) refreshOnShow();
  }, [active, scope]);

  const setIn = (
    set: (update: (current: Set<string>) => Set<string>) => void,
    path: string,
    on: boolean,
  ) =>
    set((current) => {
      const next = new Set(current);
      if (on) next.add(path);
      else next.delete(path);
      return next;
    });

  const toggle = useCallback(
    async (path: string) => {
      const current = currentVisit.current;
      if (current?.visit !== visit) return;
      if (open.has(path)) return setIn(setOpen, path, false);
      if (byPath.has(path)) return setIn(setOpen, path, true);
      // Not read yet: it waits, marked as opening, and opens once it is.
      if (opening.has(path)) return;
      setIn(setOpening, path, true);
      await load(path);
      if (currentVisit.current !== current) return;
      setIn(setOpening, path, false);
      setIn(setOpen, path, true);
    },
    [open, byPath, opening, load, visit],
  );

  const refresh = useCallback(async () => {
    const current = currentVisit.current;
    if (current?.visit !== visit) return;
    const request = ++current.refresh;
    setRefreshing(true);
    await refreshAll();
    if (currentVisit.current === current && current.refresh === request) setRefreshing(false);
  }, [refreshAll, visit]);

  // Depth first: each open folder's entries right under it.
  const rows = useMemo(() => {
    const out: TreeRow[] = [];
    const walk = (dir: string, depth: number) => {
      const folder = byPath.get(dir);
      if (!folder || !("entries" in folder)) return;
      for (const entry of folder.entries) {
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        const isOpen = entry.isDir && open.has(path);
        const child = byPath.get(path);
        out.push({
          path,
          entry,
          depth,
          expanded: isOpen,
          loaded: !!child,
          loading: opening.has(path),
          ...(isOpen && child && "error" in child
            ? { error: child.error }
            : {}),
        });
        if (isOpen) walk(path, depth + 1);
      }
    };
    walk("", 0);
    return out;
  }, [byPath, open, opening]);

  // A level ahead: the shown folders not read yet, a few at a time. Each read
  // that lands changes the rows, which reads the next ones.
  useEffect(() => {
    const current = currentVisit.current;
    if (!active || current?.visit !== visit) return;
    const inFlight = current.pending.size;
    rows
      .filter(
        (row) =>
          row.entry.isDir &&
          !row.entry.ignored &&
          !row.loaded &&
          !current.pending.has(row.path),
      )
      .slice(0, Math.max(0, PREFETCH - inFlight))
      .forEach((row) => void load(row.path));
  }, [active, rows, visit, load]);

  const root = byPath.get("");
  return {
    rows,
    /** Whether the root has been read, successfully or not. */
    ready: !!root,
    error: root && "error" in root ? root.error : null,
    toggle,
    refresh,
    refreshing,
  };
}
