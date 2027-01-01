// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { AddRemoteProjectDialog } from "./AddRemoteProjectDialog";
import {
  remoteProjectFor,
  rememberRemoteProject,
} from "../model/remoteProjects";
import { MachinePicker } from "./MachinePicker";
import {
  OPEN_CONNECTIONS_EVENT,
  refreshRemoteMachines,
} from "../model/connections";
import { isLocalProject, looksLikeProject } from "../../projects/model/recents";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// Remote machines are built in and switched on for these tests; the gate has its own tests in remoteGate.test.ts.
vi.mock("../model/remoteGate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model/remoteGate")>()),
  remoteMachinesBuilt: () => true,
  remoteMachinesEnabled: () => true,
  useRemoteMachinesEnabled: () => true,
}));

let root: Root;
let container: HTMLDivElement;
let machines: unknown[];
const opened: string[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  opened.length = 0;
  machines = [
    {
      id: "machine",
      name: "Home server",
      endpoint: "ssh://home",
      environmentId: "env",
    },
  ];
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (command, input) => {
    if (command === "remote_machines") return machines;
    const { method, params } = input as {
      method: string;
      params: { path?: string; cwd?: string };
    };
    if (method === "environment.describe") {
      const { machineId } = input as { machineId: string };
      if (machineId === "offline") throw new Error("Offline");
      return {
        protocolVersion: machineId === "legacy" ? 0 : 1,
        environmentId: machineId === "second" ? "second-env" : "env",
        providers: ["ante"],
        capabilities: ["workspace.run"],
      };
    }
    if (method === "projects.browse" && params.path === "/home/me/code/app")
      return {
        path: "/home/me/code/app",
        parent: "/home/me/code",
        entries: [],
      };
    if (method === "projects.browse")
      return params.path === "/home/me/code"
        ? {
            path: "/home/me/code",
            parent: "/home/me",
            entries: [{ name: "app", path: "/home/me/code/app" }],
          }
        : {
            path: "/home/me",
            parent: "/home",
            entries: [{ name: "code", path: "/home/me/code" }],
          };
    if (method === "projects.open")
      return { id: "host-project", cwd: params.cwd, name: "app" };
    throw new Error(`Unexpected ${method}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function render() {
  // The app runs in StrictMode, which remounts components in development.
  await act(async () =>
    root.render(
      createElement(
        StrictMode,
        null,
        createElement(AddRemoteProjectDialog, {
          onCancel: vi.fn(),
          onOpen: (key: string) => opened.push(key),
        }),
      ),
    ),
  );
  for (let i = 0; i < 4; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}
const button = (text: string) =>
  [...document.body.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.includes(text),
  )!;

async function openPicker(cwd = "/local", onStartSwarm?: () => void) {
  const onPick = vi.fn();
  await act(async () =>
    root.render(
      createElement(MachinePicker, {
        cwd,
        localCwd: "/local",
        onPick,
        onStartSwarm,
      }),
    ),
  );
  await act(async () => container.querySelector("button")!.click());
  return onPick;
}

it("hands the remote-first draft's exact placement to Swarm without switching Single", async () => {
  const onStartSwarm = vi.fn();
  const { key } = rememberRemoteProject("env", {
    id: "a",
    name: "app",
    cwd: "/work/app",
  });
  const onPick = await openPicker(key, onStartSwarm);
  await act(async () => button("Compose swarm here").click());
  expect(onStartSwarm).toHaveBeenCalledWith({
    kind: "remote",
    machineId: "machine",
    cwd: key,
  });
  expect(onPick).not.toHaveBeenCalled();
});

it("updates the open picker and only emits a reachable machine's project key", async () => {
  const saved = machines;
  machines = [];
  const onPick = await openPicker();
  expect(button("Add machine…")).toBeTruthy();
  rememberRemoteProject("env", { id: "a", name: "app", cwd: "/work/app" });
  machines = [
    ...saved,
    { id: "offline", name: "Offline VM", environmentId: "other" },
    { id: "wrong", name: "Different host", environmentId: "unexpected" },
    { id: "legacy", name: "Old protocol", environmentId: "env" },
  ];
  await act(async () => refreshRemoteMachines());
  expect(button("Offline VM").disabled).toBe(true);
  expect(button("Different host").disabled).toBe(true);
  expect(button("Old protocol").disabled).toBe(true);
  expect(invoke).toHaveBeenCalledWith("remote_request", {
    machineId: "machine",
    method: "environment.describe",
    params: { supportedProviders: expect.arrayContaining(["ante"]) },
  });
  await act(async () => button("Home server").click());
  expect(onPick).toHaveBeenCalledWith({
    kind: "remote",
    machineId: "machine",
    cwd: "remote://env/work/app",
  });
});

it("opens Connections without changing the target and returns to the original local folder explicitly", async () => {
  const settings = vi.fn();
  window.addEventListener(OPEN_CONNECTIONS_EVENT, settings, { once: true });
  const onPick = await openPicker("remote://env/work/app");
  await act(async () => button("Add machine…").click());
  expect(settings).toHaveBeenCalledOnce();
  expect(onPick).not.toHaveBeenCalled();
  await act(async () => container.querySelector("button")!.click());
  await act(async () => button("This Mac").click());
  expect(onPick).toHaveBeenCalledWith({ kind: "local", cwd: "/local" });
});

it("pins the folder browser to the chosen machine even if that machine disappears", async () => {
  machines.push({
    id: "second",
    name: "Build VM",
    environmentId: "second-env",
  });
  const onPick = await openPicker();
  await act(async () => button("Build VM").click());
  expect(invoke).toHaveBeenCalledWith(
    "remote_request",
    expect.objectContaining({ machineId: "second", method: "projects.browse" }),
  );
  machines = machines.slice(0, 1);
  await act(async () => refreshRemoteMachines());
  expect(document.body.textContent).toContain(
    "This machine is no longer connected",
  );
  expect(onPick).not.toHaveBeenCalled();
});

it("browses a machine's folders and adds the chosen one as a project", async () => {
  await render();
  await act(async () => button("code").click());
  await act(async () => button("app").click());
  const path = document.body.querySelector<HTMLInputElement>(
    'input[aria-label="Folder path on the machine"]',
  )!;
  expect(path.value).toBe("/home/me/code/app");
  expect(path.getAttribute("spellcheck")).toBe("false");
  await act(async () => button("Open").click());
  expect(opened).toEqual(["remote://env/home/me/code/app"]);
  expect(remoteProjectFor(opened[0])).toEqual({
    key: "remote://env/home/me/code/app",
    environmentId: "env",
    projectId: "host-project",
    cwd: "/home/me/code/app",
  });
  // It is a rail project, but never a folder on this computer.
  expect(looksLikeProject(opened[0])).toBe(true);
  expect(isLocalProject(opened[0])).toBe(false);
});

it("points to Settings when no machine is connected", async () => {
  machines = [];
  await render();
  expect(document.body.textContent).toContain("No machines are connected yet");
  expect(button("Add a machine")).toBeTruthy();
});

it("ignores a project that finishes opening after cancellation", async () => {
  const original = vi.mocked(invoke).getMockImplementation()!;
  let finish!: (value: unknown) => void;
  vi.mocked(invoke).mockImplementation((command, input) => {
    if ((input as { method?: string } | undefined)?.method === "projects.open")
      return new Promise((resolve) => {
        finish = resolve;
      });
    return original(command, input);
  });
  await render();
  await act(async () => button("Open").click());
  await act(async () => button("Cancel").click());
  await act(async () => finish({ id: "late", cwd: "/home/me", name: "me" }));
  expect(opened).toEqual([]);
});
