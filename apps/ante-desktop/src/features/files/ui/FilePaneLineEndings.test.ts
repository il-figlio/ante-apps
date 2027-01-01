// @vitest-environment happy-dom
import { EditorView } from "@codemirror/view";
import { Storage } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FILE_EDITOR_AUTOSAVE_DELAY_MS, FileEditor } from "./FileEditor";
import { saveAutosave, saveFormatOnSave } from "../../settings/model/settings";
import { keepDraftsOf, moveCount, movedTo, noteFileMoved, noteUnsavedOutsideTabs, unsavedOutsideTabs } from "../model/editorDrafts";
import { fileWritesSettled, movingFiles } from "../model/fileWrites";
import { invalidateWatchedFiles } from "../model/fileWatch";

const disk = vi.hoisted(() => ({ content: "" }));
const written = vi.hoisted(() => ({ content: null as string | null }));
const formatText = vi.hoisted(() => vi.fn(async () => null));
const invoke = vi.hoisted(() =>
  vi.fn(async (command: string, args?: Record<string, unknown>) => {
    if (command === "read_text_file") return disk.content;
    if (command === "write_text_file") {
      const lines = (text: unknown) => String(text).replace(/\r\n?/g, "\n");
      if (args?.expected !== undefined && lines(args.expected) !== lines(disk.content)) return false;
      written.content = disk.content = args?.content as string;
      return true;
    }
    if (command === "stat_files") return [];
    throw new Error(`Unexpected command: ${command}`);
  }),
);
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));
vi.mock("../../../shared/lib/format", () => ({ formatText }));
const defaultInvoke = invoke.getMockImplementation()!;

describe("file editor line endings", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    // CodeMirror schedules timers while mounting. Keep those callbacks on the
    // same clock as the autosave debounce instead of switching clocks afterward.
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("localStorage", new Storage());
    invoke.mockClear();
    formatText.mockReset();
    formatText.mockResolvedValue(null);
    written.content = null;
    saveAutosave(true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderEditor(path: string) {
    // Keep the same FileEditor instance so its save queue survives the switch.
    await act(async () =>
      root.render(
        createElement(FileEditor, {
          path,
          cwd: "/repo",
          active: true,
          onDirtyChange: () => {},
        }),
      ),
    );
    await act(async () =>
      vi.waitFor(() =>
        expect(container.querySelector(".cm-editor")).not.toBeNull(),
      ),
    );
    return EditorView.findFromDOM(
      container.querySelector<HTMLElement>(".cm-editor")!,
    )!;
  }

  it("saves a CRLF file back with CRLF line endings", async () => {
    disk.content = "alpha\r\nbeta\r\n";

    const view = await renderEditor("/repo/notes.txt");
    // The document itself is LF-only.
    expect(view.state.doc.toString()).toBe("alpha\nbeta\n");

    await act(async () => {
      view.dispatch({ changes: { from: 0, insert: "intro\n" } });
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", ctrlKey: true }),
      );
    });

    await act(async () =>
      vi.waitFor(() =>
        expect(written.content).toBe("intro\r\nalpha\r\nbeta\r\n"),
      ),
    );
    expect(invoke).toHaveBeenCalledWith("write_text_file", {
      path: "/repo/notes.txt",
      content: "intro\r\nalpha\r\nbeta\r\n",
      expected: "alpha\nbeta\n",
    });
  });

  it("automatically saves after typing stops", async () => {
    disk.content = "alpha\n";
    const view = await renderEditor("/repo/notes.txt");

    await act(async () => {
      view.dispatch({ changes: { from: 0, insert: "first " } });
      await vi.advanceTimersByTimeAsync(FILE_EDITOR_AUTOSAVE_DELAY_MS - 1);
    });
    expect(written.content).toBeNull();

    await act(async () => {
      view.dispatch({ changes: { from: 0, insert: "second " } });
      await vi.advanceTimersByTimeAsync(FILE_EDITOR_AUTOSAVE_DELAY_MS - 1);
    });
    expect(written.content).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() =>
        expect(written.content).toBe("second first alpha\n"),
      );
    });
  });

  describe("unsaved text", () => {
    const type = async (view: EditorView, insert: string) =>
      act(async () => view.dispatch({ changes: { from: 0, insert } }));
    const shown = () => EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!.state.doc.toString();
    const draw = (path: string, draftKey: string, extra: object = {}, at: Root = root) =>
      act(async () => {
        at.render(createElement(FileEditor, { path, draftKey, cwd: "/repo", active: true, onDirtyChange: dirty, ...extra }));
        await vi.advanceTimersByTimeAsync(1);
      });
    const dirty = vi.fn();
    beforeEach(() => {
      dirty.mockClear();
      saveAutosave(false);
      disk.content = "alpha\r\n";
    });

    it.each([
      ["a file", "/repo/notes.txt", "/repo/other.txt", "/repo/notes.txt", "/repo/other.txt"],
      ["a file, to a kind that is drawn differently", "/repo/notes.txt", "/repo/notes.md", "/repo/notes.txt", "/repo/notes.md"],
      ["its folder", "/repo/a", "/repo/b", "/repo/a/notes.txt", "/repo/b/notes.txt"],
    ])("stays when %s is renamed, and is saved under the new name", async (_what, from, to, before, after) => {
      await draw(before, "t1");
      await type(await renderedView(), "typed ");
      noteFileMoved(from, to);
      await draw(after, "t1");
      expect(shown()).toBe("typed alpha\n");
      expect(dirty).toHaveBeenLastCalledWith(after, true);
      await act(async () => {
        container.querySelector(".cm-content")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(invoke).toHaveBeenCalledWith("write_text_file", { path: after, content: "typed alpha\r\n" });
      expect(dirty).toHaveBeenLastCalledWith(after, false);
    });

    it("stays when the tab goes to another pane, and is not given to another file", async () => {
      await draw("/repo/notes.txt", "t2");
      await type(await renderedView(), "typed ");
      const second = document.createElement("div");
      container.append(second);
      const other = createRoot(second);
      await act(async () => root.unmount());
      root = other;
      await draw("/repo/notes.txt", "t2");
      expect(shown()).toBe("typed alpha\n");
      // The same tab, a different file: read from the disk.
      await draw("/repo/unrelated.txt", "t2");
      expect(shown()).toBe("alpha\n");
      expect(written.content).toBeNull();
    });

    it("is not called unsaved any more when its save ended while the tab had no editor", async () => {
      await draw("/repo/notes.txt", "t2b");
      await type(await renderedView(), "typed ");
      expect(dirty).toHaveBeenLastCalledWith("/repo/notes.txt", true);
      await act(async () => root.unmount());
      keepDraftsOf(new Set());
      dirty.mockClear();
      root = createRoot(container);
      // Known at once, also while the file is still being read.
      invoke.mockImplementation((command, args) => (command === "read_text_file" ? new Promise(() => undefined) : defaultInvoke(command, args)));
      try {
        await draw("/repo/notes.txt", "t2b");
        expect(dirty).toHaveBeenLastCalledWith("/repo/notes.txt", false);
      } finally {
        invoke.mockImplementation(defaultInvoke);
      }
    });

    it("outside a tab it is kept until it is saved, and counted before quitting", async () => {
      const extra = { onDirtyChange: (path: string, unsaved: boolean) => noteUnsavedOutsideTabs(`changes:${path}`, unsaved) };
      await draw("/repo/notes.txt", "changes:/repo/notes.txt", extra);
      await type(await renderedView(), "typed ");
      expect(unsavedOutsideTabs()).toBe(1);
      await act(async () => root.unmount());
      keepDraftsOf(new Set());
      root = createRoot(container);
      await draw("/repo/notes.txt", "changes:/repo/notes.txt", extra);
      expect(shown()).toBe("typed alpha\n");
      await act(async () => {
        container.querySelector(".cm-content")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(unsavedOutsideTabs()).toBe(0);
    });

    it("is gone once the tab was closed without saving", async () => {
      await draw("/repo/notes.txt", "t3");
      await type(await renderedView(), "typed ");
      await act(async () => root.unmount());
      keepDraftsOf(new Set());
      root = createRoot(container);
      await draw("/repo/notes.txt", "t3");
      expect(shown()).toBe("alpha\n");
    });

    it("is not saved by itself over a change made while it had no editor, and that is said", async () => {
      for (const autosave of [true, false]) {
        saveAutosave(autosave);
        disk.content = "alpha\r\n";
        written.content = null;
        await draw("/repo/notes.txt", `t4${autosave}`);
        await type(await renderedView(), "typed ");
        await act(async () => root.unmount());
        disk.content = "the agent's\r\n";
        root = createRoot(container);
        await draw("/repo/notes.txt", `t4${autosave}`);
        await act(async () => vi.advanceTimersByTimeAsync(FILE_EDITOR_AUTOSAVE_DELAY_MS * 3));
        expect(shown()).toBe("typed alpha\n");
        expect(written.content).toBeNull();
        expect(container.textContent).toContain("Changed on disk");
        // Saved on purpose, it is the person's choice, and autosave goes on.
        await act(async () => {
          container.querySelector(".cm-content")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(written.content).toBe("typed alpha\r\n");
        expect(container.textContent).not.toContain("Changed on disk");
      }
    });

    it("stays through two renames in a row, and is not lost to an editor of another file", async () => {
      await draw("/repo/a.txt", "t5");
      await type(await renderedView(), "typed ");
      await act(async () => root.unmount());
      noteFileMoved("/repo/a.txt", "/repo/b.txt");
      noteFileMoved("/repo/b.txt", "/repo/dir/c.txt");
      noteFileMoved("/repo/dir", "/repo/other");
      for (const [path, text] of [["/repo/unrelated.txt", "alpha\n"], ["/repo/other/c.txt", "typed alpha\n"]]) {
        root = createRoot(container);
        await draw(path, "t5");
        expect(shown()).toBe(text);
        await act(async () => root.unmount());
      }
      root = createRoot(container);
      await draw("/repo/other/c.txt", "t5");
      noteFileMoved("/repo/other/c.txt", "/repo/d.txt");
      noteFileMoved("/repo/d.txt", "/repo/e.md");
      await draw("/repo/e.md", "t5");
      expect(shown()).toBe("typed alpha\n");
      // A new file under the old name is another file.
      expect(movedTo("/repo/a.txt", "/repo/e.md", moveCount())).toBeUndefined();
    });

    describe("while it is being written", () => {
      /** Every write waits until it is let through. */
      const slow = () => {
        const waiting: ((fail?: boolean) => void)[] = [];
        invoke.mockImplementation(async (command, args) => {
          if (command === "write_text_file") {
            const failed = await new Promise<boolean>((resolve) => waiting.push((fail = false) => resolve(fail)));
            if (failed) throw new Error("disk full");
          }
          return defaultInvoke(command, args);
        });
        return waiting;
      };
      const press = () =>
        act(async () => {
          container.querySelector(".cm-content")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
          await vi.advanceTimersByTimeAsync(1);
        });
      const letThrough = (go: () => void) =>
        act(async () => {
          go();
          await vi.advanceTimersByTimeAsync(1);
        });
      const undo = async (view: EditorView, length: number) => act(async () => view.dispatch({ changes: { from: 0, to: length } }));
      const reopen = async (path: string, key: string) => {
        await act(async () => root.unmount());
        root = createRoot(container);
        await draw(path, key);
      };
      afterEach(() => invoke.mockImplementation(defaultInvoke));

      it("text that was put back counts as unsaved, and is still there after the tab moves", async () => {
        const waiting = slow();
        await draw("/repo/notes.txt", "w1");
        const view = await renderedView();
        await type(view, "typed ");
        await press();
        await undo(view, 6);
        // The file will hold "typed alpha", the editor shows "alpha".
        expect(dirty).toHaveBeenLastCalledWith("/repo/notes.txt", true);
        await reopen("/repo/notes.txt", "w1");
        expect(shown()).toBe("alpha\n");
        await letThrough(waiting[0]);
        expect(disk.content).toBe("typed alpha\r\n");
        expect(shown()).toBe("alpha\n");
        expect(dirty).toHaveBeenLastCalledWith("/repo/notes.txt", true);
        await press();
        await letThrough(waiting[1]);
        expect(disk.content).toBe("alpha\r\n");
        expect(dirty).toHaveBeenLastCalledWith("/repo/notes.txt", false);
      });

      it("a write that fails leaves only what the disk has as saved", async () => {
        const waiting = slow();
        await draw("/repo/notes.txt", "w2");
        const view = await renderedView();
        await type(view, "typed ");
        await press();
        await letThrough(() => waiting[0](true));
        expect(dirty).toHaveBeenLastCalledWith("/repo/notes.txt", true);
        await undo(view, 6);
        expect(dirty).toHaveBeenLastCalledWith("/repo/notes.txt", false);
      });

      it("two writes at once arrive in order, and the text is saved only with the last", async () => {
        const waiting = slow();
        await draw("/repo/notes.txt", "w3");
        const view = await renderedView();
        await type(view, "one ");
        await press();
        await type(view, "two ");
        await press();
        expect(waiting).toHaveLength(1);
        await letThrough(waiting[0]);
        expect(dirty).toHaveBeenLastCalledWith("/repo/notes.txt", true);
        await letThrough(waiting[1]);
        expect(disk.content).toBe("two one alpha\r\n");
        expect(dirty).toHaveBeenLastCalledWith("/repo/notes.txt", false);
      });

      it("a tab that comes back during the write learns that it was saved", async () => {
        const waiting = slow();
        await draw("/repo/notes.txt", "w4");
        await type(await renderedView(), "typed ");
        await press();
        await reopen("/repo/notes.txt", "w4");
        expect(dirty).toHaveBeenLastCalledWith("/repo/notes.txt", true);
        await letThrough(waiting[0]);
        expect(shown()).toBe("typed alpha\n");
        expect(dirty).toHaveBeenLastCalledWith("/repo/notes.txt", false);
        expect(container.textContent).not.toContain("Changed on disk");
      });

      it("closing and quitting wait for the formatter and the write after it, for a while", async () => {
        const waiting = slow();
        saveFormatOnSave(true);
        let formatted!: (value: null) => void;
        formatText.mockImplementationOnce(() => new Promise<null>((resolve) => (formatted = resolve)));
        await draw("/repo/notes.txt", "w5", { formatOnSave: true });
        await type(await renderedView(), "typed ");
        await press();
        let settled = false;
        void fileWritesSettled().then(() => (settled = true));
        await letThrough(() => formatted(null));
        expect(settled).toBe(false);
        await letThrough(waiting[0]);
        expect(settled).toBe(true);
        // One that never ends does not keep the window.
        await type(await renderedView(), "more ");
        await press();
        settled = false;
        void fileWritesSettled().then(() => (settled = true));
        await act(async () => vi.advanceTimersByTimeAsync(5_000));
        expect(settled).toBe(true);
        await letThrough(waiting[1]);
      });

      it("a checkbox whose write fails does not take back what was typed since", async () => {
        disk.content = "- [ ] task\n";
        await draw("/repo/tasks.md", "w7");
        const tab = (name: string) =>
          act(async () => {
            [...container.querySelectorAll<HTMLElement>('[aria-label="Markdown view"] [role="tab"]')].find((entry) => (entry.getAttribute("aria-label") ?? entry.textContent ?? "").includes(name))!.click();
            await vi.advanceTimersByTimeAsync(1);
          });
        const waiting = slow();
        await tab("Preview");
        await letThrough(() => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
        await tab("Source");
        const view = await renderedView();
        expect(view.state.doc.toString()).toBe("- [x] task\n");
        await type(view, "typed ");
        await letThrough(() => waiting[0](true));
        expect(shown()).toBe("typed - [x] task\n");
        expect(dirty).toHaveBeenLastCalledWith("/repo/tasks.md", true);
      });

      it("a rename does not wait for the formatter, and nothing is saved under the old name", async () => {
        const waiting = slow();
        saveFormatOnSave(true);
        let formatted!: (value: null) => void;
        formatText.mockImplementationOnce(() => new Promise<null>((resolve) => (formatted = resolve)));
        await draw("/repo/f1.txt", "w8", { formatOnSave: true });
        await type(await renderedView(), "typed ");
        await press();
        const rename = vi.fn(async () => noteFileMoved("/repo/f1.txt", "/repo/f2.txt"));
        await letThrough(() => void movingFiles("/repo/f1.txt", rename));
        expect(rename).toHaveBeenCalledTimes(1);
        // As the app does: the tab follows the file.
        await draw("/repo/f2.txt", "w8", { formatOnSave: true });
        await letThrough(() => formatted(null));
        const paths = () => invoke.mock.calls.flatMap(([command, args]) => (command === "write_text_file" ? [args?.path] : []));
        if (waiting.length === 0) {
          // What was not written is still there, and still counts as unsaved.
          expect(dirty).toHaveBeenLastCalledWith("/repo/f2.txt", true);
          await press();
        }
        await letThrough(waiting[0]);
        expect(paths()).toEqual(["/repo/f2.txt"]);
        expect(disk.content).toBe("typed alpha\r\n");
        expect(dirty).toHaveBeenLastCalledWith("/repo/f2.txt", false);
        saveFormatOnSave(false);
      });

      it("a rename waits for a write however long it takes, says so, and holds up no other file", async () => {
        const waiting = slow();
        await draw("/repo/s1.txt", "w9");
        await type(await renderedView(), "typed ");
        await press();
        const rename = vi.fn(async () => undefined);
        const other = vi.fn(async () => undefined);
        const told = vi.fn();
        void movingFiles("/repo/s1.txt", rename, told);
        void movingFiles("/repo/other.txt", other);
        await act(async () => vi.advanceTimersByTimeAsync(60_000));
        expect(other).toHaveBeenCalledTimes(1);
        expect(told).toHaveBeenCalledTimes(1);
        expect(rename).not.toHaveBeenCalled();
        await letThrough(waiting[0]);
        expect(rename).toHaveBeenCalledTimes(1);
      });

      it("a write that ends while its tab has no editor leaves the next editor clean", async () => {
        const waiting = slow();
        await draw("/repo/notes.txt", "w10");
        await type(await renderedView(), "typed ");
        await press();
        await act(async () => root.unmount());
        await letThrough(waiting[0]);
        dirty.mockClear();
        root = createRoot(container);
        await draw("/repo/notes.txt", "w10");
        await renderedView();
        expect(dirty).toHaveBeenLastCalledWith("/repo/notes.txt", false);
      });

      it("a save does not replace what another program or window wrote, until it is pressed again", async () => {
        await draw("/repo/notes.txt", "w11");
        await type(await renderedView(), "typed ");
        disk.content = "from elsewhere\n";
        await press();
        await letThrough(() => undefined);
        expect(disk.content).toBe("from elsewhere\n");
        expect(shown()).toBe("typed alpha\n");
        await press();
        await letThrough(() => undefined);
        expect(disk.content.replace(/\r/g, "")).toBe("typed alpha\n");
      });

      it("a rename waits for the write, and a save during the rename goes to the new name", async () => {
        const waiting = slow();
        const file = (path: string) => invoke.mock.calls.filter(([command, args]) => command === "write_text_file" && args?.path === path).length;
        await draw("/repo/a1.txt", "w6");
        const view = await renderedView();
        await type(view, "one ");
        await press();
        let renamed!: () => void;
        const rename = vi.fn(async () => {
          await new Promise<void>((resolve) => (renamed = resolve));
          noteFileMoved("/repo/a1.txt", "/repo/b1.txt");
        });
        void movingFiles("/repo/a1.txt", rename);
        await letThrough(() => undefined);
        expect(rename).not.toHaveBeenCalled();
        await letThrough(waiting[0]);
        expect(rename).toHaveBeenCalledTimes(1);
        await type(view, "two ");
        await press();
        expect(file("/repo/a1.txt")).toBe(1);
        await letThrough(renamed);
        expect(file("/repo/a1.txt")).toBe(1);
        expect(file("/repo/b1.txt")).toBe(1);
        await letThrough(waiting[1]);
        expect(disk.content).toBe("two one alpha\r\n");
      });
    });

    async function renderedView() {
      await vi.waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
      return EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    }
  });

  it("keeps changes dirty when autosave is disabled", async () => {
    disk.content = "alpha\n";
    saveAutosave(false);
    const view = await renderEditor("/repo/notes.txt");

    await act(async () => {
      view.dispatch({ changes: { from: 0, insert: "changed " } });
      await vi.advanceTimersByTimeAsync(FILE_EDITOR_AUTOSAVE_DELAY_MS);
    });

    expect(written.content).toBeNull();
  });

  it("does not autosave over an external file change", async () => {
    disk.content = "alpha\n";
    const path = "/repo/notes.txt";
    const view = await renderEditor(path);

    await act(async () => {
      view.dispatch({ changes: { from: 0, insert: "local " } });
      disk.content = "external\n";
      invalidateWatchedFiles([path]);
      await vi.advanceTimersByTimeAsync(FILE_EDITOR_AUTOSAVE_DELAY_MS);
    });

    expect(written.content).toBeNull();
    expect(view.state.doc.toString()).toBe("local alpha\n");
  });

  describe("a file that goes back to what was first loaded", () => {
    const path = "/repo/notes.txt";
    const type = (view: EditorView, insert: string) => act(async () => view.dispatch({ changes: { from: 0, insert } }));
    const pause = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    const goesBack = () => {
      disk.content = "alpha\n";
      invalidateWatchedFiles([path]);
    };
    const saved = async () => {
      disk.content = "alpha\n";
      const view = await renderEditor(path);
      await type(view, "first ");
      await pause(FILE_EDITOR_AUTOSAVE_DELAY_MS);
      expect(disk.content).toBe("first alpha\n");
      return view;
    };

    it("is shown, and what is typed next goes over that", async () => {
      const view = await saved();
      goesBack();
      await pause(100);
      expect(view.state.doc.toString()).toBe("alpha\n");
      await type(view, "next ");
      await pause(FILE_EDITOR_AUTOSAVE_DELAY_MS);
      expect(disk.content).toBe("next alpha\n");
    });

    it("is shown in another pane that got the tab during the save", async () => {
      disk.content = "alpha\n";
      saveAutosave(false);
      let write!: () => void;
      const at = async (draftKey: string, key: string) => {
        await act(async () => root.render(createElement(FileEditor, { key, path, draftKey, cwd: "/repo", active: true, onDirtyChange: () => {} })));
        await pause(1);
        return EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
      };
      const first = await at("tab", "one");
      await type(first, "first ");
      invoke.mockImplementation((command, args) =>
        command === "write_text_file"
          ? new Promise<void>((resolve) => (write = resolve)).then(() => defaultInvoke(command, args))
          : defaultInvoke(command, args),
      );
      await act(async () => void first.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true })));
      const second = await at("tab", "two");
      await act(async () => write());
      await pause(1);
      invoke.mockImplementation(defaultInvoke);
      expect(disk.content).toBe("first alpha\n");
      goesBack();
      await pause(100);
      expect(second.state.doc.toString()).toBe("alpha\n");
    });

    it("does not take what is typed and not saved yet", async () => {
      const view = await saved();
      await type(view, "typed ");
      goesBack();
      await pause(FILE_EDITOR_AUTOSAVE_DELAY_MS + 100);
      expect(view.state.doc.toString()).toBe("typed first alpha\n");
      expect(disk.content).toBe("alpha\n");
      expect(container.textContent).toMatch(/changed on disk/i);
    });

    it("leaves no moment to type between the read and the new text", async () => {
      const view = await saved();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
      let read!: (text: string) => void;
      invoke.mockImplementation((command, args) =>
        command === "read_text_file" ? new Promise<string>((resolve) => (read = resolve)) : defaultInvoke(command, args),
      );
      goesBack();
      await vi.advanceTimersByTimeAsync(60);
      read("alpha\n");
      // Only promises, no turn of the event loop in which a key could arrive.
      for (let n = 0; n < 20; n += 1) await Promise.resolve();
      expect(view.state.doc.toString()).toBe("alpha\n");
      invoke.mockImplementation(defaultInvoke);
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    });

    it("shows what was saved during the read, not what was read before", async () => {
      const view = await saved();
      let read: ((text: string) => void) | undefined;
      invoke.mockImplementation((command, args) =>
        command === "read_text_file" && !read ? new Promise<string>((resolve) => (read = resolve)) : defaultInvoke(command, args),
      );
      act(() => invalidateWatchedFiles([path]));
      await pause(60);
      const before = disk.content;
      await type(view, "more ");
      await pause(FILE_EDITOR_AUTOSAVE_DELAY_MS);
      expect(disk.content).toBe("more first alpha\n");
      await act(async () => read!(before));
      await pause(60);
      expect(view.state.doc.toString()).toBe("more first alpha\n");
      invoke.mockImplementation(defaultInvoke);
    });

    it("is not brought back by a setting that builds the editor again", async () => {
      await saved();
      await act(async () => {
        root.render(createElement(FileEditor, { path, cwd: "/repo", active: true, showDiff: true, onDirtyChange: () => {} }));
      });
      await pause(1);
      const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
      expect(view.state.doc.toString()).toBe("first alpha\n");
    });
  });

  it("does not autosave an external change detected during formatting", async () => {
    disk.content = "alpha\n";
    const path = "/repo/notes.ts";
    let finishFormatting!: (value: {
      formatted: string;
      cursorOffset: number;
    }) => void;
    formatText.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFormatting = resolve;
        }),
    );
    const view = await renderEditor(path);

    await act(async () => {
      view.dispatch({ changes: { from: 0, insert: "local " } });
      await vi.advanceTimersByTimeAsync(FILE_EDITOR_AUTOSAVE_DELAY_MS);
      await vi.waitFor(() => expect(formatText).toHaveBeenCalledOnce());
    });

    await act(async () => {
      disk.content = "external\n";
      invalidateWatchedFiles([path]);
      finishFormatting({ formatted: "local alpha\n", cursorOffset: 6 });
      await Promise.resolve();
    });

    expect(written.content).toBeNull();
    expect(view.state.doc.toString()).toBe("local alpha\n");
  });

  it("restores a pending autosave after a manual save fails", async () => {
    disk.content = "alpha\n";
    let writeAttempts = 0;
    invoke.mockImplementation(async (command, args) => {
      if (command === "write_text_file" && ++writeAttempts === 1) {
        throw new Error("disk unavailable");
      }
      return defaultInvoke(command, args);
    });
    const view = await renderEditor("/repo/notes.txt");

    await act(async () => {
      view.dispatch({ changes: { from: 0, insert: "changed " } });
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", ctrlKey: true }),
      );
      await Promise.resolve();
    });
    expect(writeAttempts).toBe(1);

    // The failed write passes through the save queue before its catch handler
    // restores the autosave timer. Wait for that failure to settle first.
    await act(async () => {
      await vi.waitFor(() =>
        expect(container.textContent).toContain(
          "Save failed: disk unavailable",
        ),
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(FILE_EDITOR_AUTOSAVE_DELAY_MS);
      await vi.waitFor(() => expect(writeAttempts).toBe(2));
    });
    expect(written.content).toBe("changed alpha\n");
  });

  it("preserves queued save line endings after switching files", async () => {
    let releaseFirstWrite!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    const writes: Record<string, unknown>[] = [];
    invoke.mockImplementation(async (command, args) => {
      if (command === "write_text_file") {
        writes.push(args!);
        if (writes.length === 1) await firstWrite;
        // The mock has one disk for both files; here each of them only takes its text.
        return true;
      }
      return defaultInvoke(command, args);
    });

    try {
      disk.content = "alpha\r\nbeta\r\n";
      const view = await renderEditor("/repo/crlf.txt");
      await act(async () => {
        view.dispatch({ changes: { from: 0, insert: "first\n" } });
        view.contentDOM.dispatchEvent(
          new KeyboardEvent("keydown", { key: "s", ctrlKey: true }),
        );
      });
      expect(writes).toEqual([
        { path: "/repo/crlf.txt", content: "first\r\nalpha\r\nbeta\r\n", expected: "alpha\nbeta\n" },
      ]);

      await act(async () => {
        view.dispatch({ changes: { from: 0, insert: "second\n" } });
        view.contentDOM.dispatchEvent(
          new KeyboardEvent("keydown", { key: "s", ctrlKey: true }),
        );
      });
      expect(writes).toHaveLength(1);

      disk.content = "other\nfile\n";
      const nextView = await renderEditor("/repo/lf.txt");
      expect(nextView.state.doc.toString()).toBe(disk.content);

      await act(async () => releaseFirstWrite());
      expect(writes).toEqual([
        { path: "/repo/crlf.txt", content: "first\r\nalpha\r\nbeta\r\n", expected: "alpha\nbeta\n" },
        {
          path: "/repo/crlf.txt",
          content: "second\r\nfirst\r\nalpha\r\nbeta\r\n",
          expected: "first\nalpha\nbeta\n",
        },
      ]);
    } finally {
      await act(async () => releaseFirstWrite());
      invoke.mockImplementation(defaultInvoke);
    }
  });
});
