// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { askFirst } from "./askFirst";

type Bridge = { __TAURI_INTERNALS__?: { invoke: (command: string, args: unknown) => Promise<unknown> } };
const bridge = window as unknown as Bridge;
const SOURCE = join(process.cwd(), "src");
/** `src/init-iife.js` of tauri-plugin-dialog 2.7.2, as the app loads it into every window. */
const PLUGIN = readFileSync(join(SOURCE, "platform/tauri/dialogInit.fixture.txt"), "utf8");
const native = window.confirm;

afterEach(() => {
  window.confirm = native;
  delete bridge.__TAURI_INTERNALS__;
});

/** The plugin's Rust side answers `open`, `save` and `message` only. */
function desktop(answer: () => Promise<unknown>) {
  const invoke = vi.fn(async (command: string, _args: unknown) => {
    if (command !== "plugin:dialog|message") throw new Error(`${command} not found`);
    return answer();
  });
  bridge.__TAURI_INTERNALS__ = { invoke };
  new Function(PLUGIN)();
  return invoke;
}

it("shows why window.confirm cannot be used: it is true before anybody answers", async () => {
  desktop(async () => "Cancel");
  const answer = window.confirm("Delete it?") as unknown as Promise<unknown>;
  expect(answer).toBeInstanceOf(Promise);
  await expect(answer).rejects.toThrow("not found");
});

it("waits for the answer, and only the named button is a yes", async () => {
  let click = (_label: string) => {};
  const invoke = desktop(() => new Promise((done) => { click = done; }));
  const settled = vi.fn();
  const first = askFirst("Delete it?");
  void first.then(settled);
  await new Promise((done) => setTimeout(done, 5));
  expect(settled).not.toHaveBeenCalled();
  // A second click while the question is open asks nothing and deletes nothing.
  await expect(askFirst("Delete it?")).resolves.toBe(false);
  expect(invoke).toHaveBeenCalledTimes(1);
  click("Delete");
  await expect(first).resolves.toBe(true);
  for (const label of ["Cancel", "Yes", ""]) {
    desktop(async () => label);
    await expect(askFirst("Delete it?")).resolves.toBe(false);
  }
  desktop(async () => { throw new Error("no window"); });
  await expect(askFirst("Delete it?")).resolves.toBe(false);
  desktop(async () => "Delete");
  await expect(askFirst("Delete it?")).resolves.toBe(true);
});

it("nothing in the app asks with the browser's own confirm or prompt", () => {
  const asks = (source: string) => {
    const code = source.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*/g, "");
    return /\b(window|globalThis|self|top|parent)\s*(\?\.|\.|\[\s*["'`])\s*(confirm|prompt)\b/.test(code) ||
      ["confirm", "prompt"].some((name) =>
        // A call by the bare name, in a file that has no function of that name. A method's own line names a type.
        new RegExp(`(?<![.\\w$])(?<!async )(?<!function )${name}\\((?!\\w+\\??:)`).test(code) &&
        !new RegExp(`\\b(function|const|let)\\s+${name}\\b`).test(code));
  };
  for (const text of ['if (confirm("Delete?")) go();', "window.prompt('x')", "globalThis['confirm']('x')", "!confirm(`Delete?`)"])
    expect(asks(text), text).toBe(true);
  for (const text of ["const confirm = () => ask(q); confirm(q);", "host.confirm(id)", "confirm(id: string): void;", "// confirm('x')"])
    expect(asks(text), text).toBe(false);
  const found = readdirSync(SOURCE, { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
    .filter((path) => asks(readFileSync(join(SOURCE, path), "utf8")));
  expect(found).toEqual([]);
});
