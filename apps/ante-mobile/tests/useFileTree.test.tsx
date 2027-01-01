import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeHost, openHost } from "@/features/connection/hostWrites";
import { useFileTree } from "@/features/connection/useFileTree";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mock = vi.hoisted(() => ({ host: "", command: vi.fn() }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    command: mock.command,
    pairing: { desktop: { fingerprint: mock.host } },
  }),
}));

const A = "a".repeat(64);
const B = "b".repeat(64);
const files = (name: string) => ({ entries: [{ name, isDir: false, ignored: false }] });
let root: ReturnType<typeof createRoot>;
let tree: ReturnType<typeof useFileTree>;
let commits: string[][];
const paths = () => tree.rows.map((row) => row.path);

function Probe() {
  const result = useFileTree("/synthetic/shared", true, "/synthetic/worktree");
  useLayoutEffect(() => {
    tree = result;
    commits.push(paths());
  });
  return null;
}

const renderHost = (host: string) => act(async () => {
  mock.host = host;
  root.render(<Probe />);
});

function holdRead() {
  let resolve!: (value: ReturnType<typeof files>) => void;
  mock.command.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  return (name: string) => act(async () => resolve(files(name)));
}

beforeEach(() => {
  openHost(A);
  openHost(B);
  mock.command.mockReset();
  root = createRoot(document.createElement("div"));
  commits = [];
});
afterEach(() => act(() => root.unmount()));

it("restores only the current host's cache, including on remount at identical paths", async () => {
  mock.command.mockResolvedValueOnce(files("a-only.txt"));
  await renderHost(A);
  expect(paths()).toEqual(["a-only.txt"]);
  act(() => root.unmount());
  root = createRoot(document.createElement("div"));
  commits = [];
  const finishB = holdRead();
  await renderHost(B);
  expect(commits).toEqual([[]]);
  await finishB("b-only.txt");
  expect(paths()).toEqual(["b-only.txt"]);
  commits = [];
  holdRead();
  await renderHost(A);
  expect(commits).toEqual([["a-only.txt"]]);
});

it("ignores a superseded visit's read and refresh completion after A → B → A", async () => {
  mock.command.mockResolvedValueOnce(files("a-cached.txt"));
  await renderHost(A);
  const finishOld = holdRead();
  await act(async () => { void tree.refresh(); });
  expect(tree.refreshing).toBe(true);

  const finishB = holdRead();
  commits = [];
  await renderHost(B);
  expect(commits).toEqual([[]]);
  expect(tree.refreshing).toBe(false);

  const finishNew = holdRead();
  await renderHost(A);
  expect(paths()).toEqual(["a-cached.txt"]);
  await act(async () => { void tree.refresh(); });
  expect(mock.command).toHaveBeenCalledTimes(4);
  await finishOld("a-stale.txt");
  await finishB("b-late.txt");
  expect(paths()).toEqual(["a-cached.txt"]);
  expect(tree.refreshing).toBe(true);
  await finishNew("a-current.txt");
  expect(paths()).toEqual(["a-current.txt"]);
  expect(tree.refreshing).toBe(false);
});

it("does not restore filenames when the same host is forgotten and paired again", async () => {
  mock.command.mockResolvedValueOnce(files("old-pairing.txt"));
  await renderHost(A);
  const finishOld = holdRead();
  await act(async () => { void tree.refresh(); });
  await closeHost(A);
  openHost(A);
  commits = [];
  const finishNew = holdRead();
  await renderHost(A);
  await finishOld("old-pairing-late.txt");
  expect(commits).toEqual([[]]);
  await finishNew("new-pairing.txt");
  expect(paths()).toEqual(["new-pairing.txt"]);
});
