import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { openPathWithDefaultApp, revealPath } from "../../../platform/tauri/fs";
import type { Note } from "../notes";

const REVEAL_LABEL = /Mac/i.test(navigator.platform)
  ? "Reveal in Finder"
  : /Win/i.test(navigator.platform)
    ? "Reveal in File Explorer"
    : "Show in file manager";

/** Where a project item lives on disk (`.ante/notes/...`), with reveal/open. */
export function ItemFileRow({ note }: { note: Note }) {
  const [path, setPath] = useState<string | null>(null);
  const projectPath = note.projectPath;
  useEffect(() => {
    let live = true;
    if (!projectPath) {
      setPath(null);
      return;
    }
    invoke<string | null>("item_file_path", { id: note.id })
      .then((value) => {
        if (live) setPath(value);
      })
      .catch(() => {
        if (live) setPath(null);
      });
    return () => {
      live = false;
    };
  }, [note.id, note.updatedAt, projectPath]);
  if (!projectPath || !path) return null;
  const rel = path.startsWith(projectPath)
    ? path.slice(projectPath.length).replace(/^[\\/]/, "")
    : path;
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-content/50"
      data-testid="item-file-row"
    >
      <span className="min-w-0 truncate font-mono" title={path}>
        {rel}
      </span>
      <button
        type="button"
        className="hover:text-content"
        onClick={() => void revealPath(path).catch(() => {})}
      >
        {REVEAL_LABEL}
      </button>
      <button
        type="button"
        className="hover:text-content"
        onClick={() => void openPathWithDefaultApp(path).catch(() => {})}
      >
        Open file
      </button>
    </div>
  );
}
