// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { ConnectionsSettings } from "../ui/ConnectionsSettings";
import { MachineSwitcher } from "../ui/MachineSwitcher";
import { connectMachine, remoteRequest, useRemoteMachines } from "./connections";
import {
  REMOTE_MACHINES_UNAVAILABLE,
  remoteMachinesBuilt,
  remoteMachinesEnabled,
  resetRemoteMachinesGate,
} from "./remoteGate";
import { searchSettings, settingsSectionsByGroup } from "../../settings/model/settings";
import { spawnRemotePty } from "../../../platform/tauri/pty";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

let container: HTMLDivElement;
let root: Root;
let ownerEnabled: boolean;
const REMOTE_COMMANDS = /^remote_(?!machines_gate|machines_set_enabled)|^pty_spawn_remote$/;
const remoteCalls = () =>
  vi.mocked(invoke).mock.calls.filter(([command]) => REMOTE_COMMANDS.test(command));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ownerEnabled = false;
  resetRemoteMachinesGate();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (command, input) => {
    if (command === "remote_machines_gate") return { built: true, enabled: ownerEnabled };
    if (command === "remote_machines_set_enabled") {
      ownerEnabled = (input as { enabled: boolean }).enabled;
      return { built: true, enabled: ownerEnabled };
    }
    if (command === "remote_machines") return [];
    throw new Error(`Unexpected command ${String(command)}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const render = async (element: ReturnType<typeof createElement>) => {
  await act(async () => root.render(element));
};

it("is off without the build flag, and the define is absent under test", () => {
  expect(remoteMachinesBuilt()).toBe(false);
  expect(remoteMachinesEnabled()).toBe(false);
});

it("hides every entry point and never calls the host when the build flag is off", async () => {
  await render(createElement(ConnectionsSettings));
  expect(container.innerHTML).toBe("");
  function Probe() {
    const { machines, loaded } = useRemoteMachines();
    return createElement("p", null, `${machines.length}:${loaded}`);
  }
  await render(createElement("div", null, createElement(Probe), createElement(MachineSwitcher, { value: "all", onChange: () => undefined })));
  expect(container.textContent).toBe("0:true");
  await expect(remoteRequest("m", "sessions.list")).rejects.toThrow(REMOTE_MACHINES_UNAVAILABLE);
  await expect(connectMachine("n", "http://127.0.0.1:3774", "t")).rejects.toThrow(REMOTE_MACHINES_UNAVAILABLE);
  await expect(spawnRemotePty("t", "m", "/", 80, 24)).rejects.toThrow(REMOTE_MACHINES_UNAVAILABLE);
  expect(invoke).not.toHaveBeenCalled();
});

it("keeps only phone pairing in Connections when remote machines are not built", () => {
  const phone = import.meta.env.VITE_PHONE_PAIRING === "1";
  expect(settingsSectionsByGroup().some(g => g.sections.some(s => s.id === "connections"))).toBe(phone);
  expect(searchSettings("phone pairing").some(r => r.section === "connections")).toBe(phone);
  expect(searchSettings("ssh remote machine").some((r) => r.section === "connections")).toBe(false);
});

it("shows Connections in a build with remote machines", () => {
  vi.stubGlobal("__ANTE_REMOTE_MACHINES__", true);
  expect(settingsSectionsByGroup().flatMap((g) => g.sections.map((s) => s.id))).toContain("connections");
});

it("in a build with remote machines, shows only the experimental switch until the owner turns it on", async () => {
  vi.stubGlobal("__ANTE_REMOTE_MACHINES__", true);
  await render(createElement(ConnectionsSettings));
  const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(container.textContent).not.toContain("Add machine");
  expect(remoteCalls()).toEqual([]);

  await act(async () => toggle.click());
  expect(invoke).toHaveBeenCalledWith("remote_machines_set_enabled", { enabled: true });
  expect(container.querySelector('[role="switch"]')!.getAttribute("aria-checked")).toBe("true");
  expect(container.textContent).toContain("Add machine");

  await act(async () => container.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
  expect(invoke).toHaveBeenCalledWith("remote_machines_set_enabled", { enabled: false });
  expect(container.textContent).not.toContain("Add machine");
});
