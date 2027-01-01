// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { remoteRequest, invoke } = vi.hoisted(() => ({ remoteRequest: vi.fn(), invoke: vi.fn() }));
vi.mock("../model/connections", () => ({ remoteRequest }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { RemoteBrowserPanel } from "./RemoteBrowserPanel";
import type { RemoteMachine } from "../model/protocol";

const machine: RemoteMachine = { id: "m1", name: "Home Mac", environmentId: "env", endpoint: "ssh://me@home", ssh: { target: "me@home", remotePort: 3774 } };
let container: HTMLDivElement;
let root: Root;
let entryState: "idle" | "entry";
let approvals: unknown[];
let shares: unknown[];
let calls: string[];

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0); });
};
const render = async (capabilities: string[]) => {
  await act(async () => {
    root.render(createElement(RemoteBrowserPanel, { machine, host: { capabilities } }));
  });
  await settle();
};
const click = async (label: string) => {
  const target = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!target) throw new Error(`No button ${label}`);
  await act(async () => { target.click(); });
  await settle();
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  entryState = "idle";
  approvals = [];
  shares = [];
  calls = [];
  remoteRequest.mockReset();
  invoke.mockReset();
  remoteRequest.mockImplementation(async (_id: string, method: string, params: Record<string, unknown> = {}) => {
    calls.push(method);
    switch (method) {
      case "browser.status": return { relayReachable: true, blind: entryState === "entry", entry: { state: entryState, origin: entryState === "entry" ? "https://accounts.example.com" : undefined, viewerRunning: entryState === "entry" } };
      case "hostApprovals.list": return approvals;
      case "tunnel.list": return { shares, ended: [], foreign: 0 };
      case "tunnel.settings.get": return { api: "https://tunnel.my-tailnet.ts.net" };
      case "browser.entry.begin": entryState = "entry"; return { viewer: { port: 41234, password: "pw", viewOnly: false }, origin: "https://accounts.example.com" };
      case "browser.entry.done": entryState = "idle"; return { origin: "https://accounts.example.com", durationMs: 1, cleared: 1 };
      case "tunnel.share.request": return { approvalId: "a1", ...params };
      case "tunnel.credentials": return { user: "ante", password: "pass-once" };
      default: return {};
    }
  });
  invoke.mockImplementation(async (command: string) => (command === "remote_viewer_forward_open" ? { localPort: 50123 } : undefined));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

it("renders nothing when the machine has neither capability", async () => {
  await render(["sessions"]);
  expect(container.innerHTML).toBe("");
});

it("offers the viewer and the owner-entry flow, and says what an entry means once it starts", async () => {
  await render(["browser"]);
  expect(container.textContent).toContain("Open remote browser");
  expect(container.textContent).toContain("Enter credentials yourself");
  await click("Enter credentials yourself");
  expect(calls).toContain("browser.entry.begin");
  expect(invoke).toHaveBeenCalledWith("remote_viewer_forward_open", { machineId: "m1", remotePort: 41234 });
  expect(container.querySelector('[role="status"]')?.textContent).toBe("You are in control at https://accounts.example.com. Agents on Home Mac cannot see or control this browser.");
  expect(container.textContent).not.toContain("Open remote browser");
  await click("Done, hand back");
  expect(calls).toContain("browser.entry.done");
  expect(invoke).toHaveBeenCalledWith("remote_forward_close", { machineId: "m1", remotePort: 41234 });
  expect(container.textContent).toContain("Enter credentials yourself");
});

it("a machine without SSH cannot open the viewer, and says why", async () => {
  await act(async () => {
    root.render(createElement(RemoteBrowserPanel, { machine: { ...machine, ssh: undefined }, host: { capabilities: ["browser"] } }));
  });
  await settle();
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent === "Enter credentials yourself")!;
  expect(button.disabled).toBe(true);
  expect(button.title).toContain("SSH");
});

it("approvals are decided here, by name, with Allow and Deny", async () => {
  approvals = [{ id: "ap1", kind: "browser.commit", title: "Approve a purchase on https://shop.example.com", phoneMayDecide: false, expiresAt: 0, detail: { method: "POST", origin: "https://shop.example.com", path: "/checkout", fields: ["card"], queryNames: [] } }];
  await render(["browser"]);
  expect(container.textContent).toContain("Approve a purchase on https://shop.example.com");
  expect(container.textContent).toContain("Fields: card");
  await click("Allow");
  expect(remoteRequest).toHaveBeenCalledWith("m1", "hostApprovals.decide", { id: "ap1", decision: "allow" });
});

it("Share this dev server: asks for the port and time, requests an approval, and lists the live link with who can reach it and a revoke", async () => {
  shares = [{ id: "s1", port: 3000, startedAt: 0, expiresAt: Date.now() + 25 * 60_000, url: "https://abc.def.tunnel.ts.net", serverClass: "tailnet", reach: "Devices on your tailnet that have the link. They also need the password.", basicAuth: true, status: "live" }];
  await render(["tunnel.share"]);
  const port = container.querySelector('input[aria-label="Port"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(port, "3000"); port.dispatchEvent(new Event("input", { bubbles: true })); });
  await click("Share this dev server");
  expect(remoteRequest).toHaveBeenCalledWith("m1", "tunnel.share.request", { port: 3000, minutes: 60, basicAuth: true });
  expect(container.textContent).toContain("Port 3000 · live · 25 min left");
  expect(container.textContent).toContain("https://abc.def.tunnel.ts.net");
  expect(container.textContent).toContain("Devices on your tailnet that have the link");
  expect(container.textContent).toContain("password pass-once");
  await click("Revoke now");
  expect(remoteRequest).toHaveBeenCalledWith("m1", "tunnel.revoke", { id: "s1" });
});

it("with no tunnel server saved, sharing cannot be requested", async () => {
  remoteRequest.mockImplementation(async (_id: string, method: string) => (method === "tunnel.settings.get" ? {} : method === "tunnel.list" ? { shares: [], ended: [], foreign: 0 } : []));
  await render(["tunnel.share"]);
  const port = container.querySelector('input[aria-label="Port"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(port, "3000"); port.dispatchEvent(new Event("input", { bubbles: true })); });
  const share = [...container.querySelectorAll("button")].find((b) => b.textContent === "Share this dev server")!;
  expect(share.disabled).toBe(true);
  expect(container.textContent).toContain("Ante has no default public server");
});
