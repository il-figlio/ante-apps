// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AccountsSection, ActionApprovals, PortsSection, SetupSection, StatsSection } from "./MachinePanel";
import type { RemoteMachine } from "../model/protocol";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// Remote machines are built in and switched on for these tests; the gate has its own tests in remoteGate.test.ts.
vi.mock("../model/remoteGate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model/remoteGate")>()),
  remoteMachinesBuilt: () => true,
  remoteMachinesEnabled: () => true,
  useRemoteMachinesEnabled: () => true,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => undefined) }));
vi.mock("../../preview/model/previewStore", () => ({ requestPreview: vi.fn() }));
import { requestPreview } from "../../preview/model/previewStore";

const machine: RemoteMachine = { id: "m1", name: "Dev box", environmentId: "e", endpoint: "ssh://x", ssh: { target: "me@box", remotePort: 3774 } };
let container: HTMLDivElement;
let root: Root;
let host: Record<string, (params: any) => unknown>;
const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };
const mount = async (el: ReturnType<typeof createElement>) => { await act(async () => root.render(el)); await flush(); };
const click = async (label: RegExp | string) => {
  const btn = [...container.querySelectorAll("button")].find((b) => (typeof label === "string" ? b.textContent === label : label.test(b.textContent ?? "")));
  if (!btn) throw new Error(`no button ${label}; have: ${[...container.querySelectorAll("button")].map((b) => b.textContent).join("|")}`);
  await act(async () => btn.click()); await flush();
};
const calls: { method: string; params: unknown }[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  calls.length = 0;
  host = {};
  vi.mocked(invoke).mockReset();
  vi.mocked(openUrl).mockClear();
  vi.mocked(invoke).mockImplementation(async (command: string, args?: any) => {
    if (command === "remote_request") {
      calls.push({ method: args.method, params: args.params });
      const h = host[args.method];
      if (!h) throw new Error("Unsupported remote operation");
      return h(args.params);
    }
    if (command === "remote_forward_list") return [];
    if (command === "remote_forward_open") return { machineId: "m1", remotePort: args.remotePort, localPort: args.remotePort, url: `http://localhost:${args.remotePort}` };
    throw new Error(`Unexpected command ${command}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); });

it("shows an unsupported note on an old host instead of failing", async () => {
  await mount(createElement(StatsSection, { machine }));
  expect(container.textContent).toContain("does not offer resource stats");
  expect(container.textContent).not.toContain("Unsupported remote operation");
});

it("shows cpu, memory and disk, the idle badge and a cost estimate from the owner's rate", async () => {
  host["machine.stats"] = () => ({ load: [0, 0, 0], cpuCount: 2, cpuPercent: 10, memory: { totalKb: 2097152, availableKb: 1048576, swapTotalKb: 0, swapFreeKb: 0 }, disks: [{ mount: "/", totalKb: 1, usedKb: 1, availKb: 1048576, percent: 95 }], uptimeSeconds: 7200, sessions: [], lowDisk: true, lowMemory: false, idleMs: 3 * 3600_000, sampledAt: 1 });
  await mount(createElement(StatsSection, { machine }));
  expect(container.textContent).toContain("10% of 2 cores");
  expect(container.textContent).toContain("Disk space is low");
  expect(container.textContent).toContain("Idle for 3 h");
  const rate = container.querySelector<HTMLInputElement>('input[aria-label="Hourly rate"]')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(rate, "0.5"); rate.dispatchEvent(new Event("input", { bubbles: true })); });
  await flush();
  expect(container.textContent).toContain("≈ 1 since boot");
});

function authHost(flowOver: Record<string, unknown>) {
  host["auth.providers"] = () => [{ provider: "github", title: "GitHub", mode: "device", runAs: "owner", installed: true }, { provider: "npm", title: "npm", mode: "terminal", runAs: "owner", installed: true }];
  host["auth.statusAll"] = () => [{ provider: "github", installed: true, signedIn: false, vendorRevokeUrl: "https://github.com/settings/applications", runAs: "owner", storage: { kind: "none", files: [] } }, { provider: "npm", installed: true, signedIn: true, vendorRevokeUrl: "https://www.npmjs.com/settings/~/tokens", runAs: "owner", storage: { kind: "file", files: [{ path: "/h/.npmrc", mode: 384, fixed: true }] } }];
  host["vault.list"] = () => ({ entries: [], expiring: [] });
  host["auth.begin"] = () => ({ id: "f1", provider: "github", state: "waiting", expiresAt: Date.now() + 300_000, ...flowOver });
  host["auth.poll"] = () => ({ id: "f1", provider: "github", state: "waiting", expiresAt: Date.now() + 300_000, ...flowOver });
}

it("Accounts: shows the code large, opens only an allow-listed address, and never asks for a token", async () => {
  authHost({ userCode: "WXYZ-1234", verificationUri: "https://github.com/login/device", uriAllowed: true });
  await mount(createElement(AccountsSection, { machine }));
  expect(container.textContent).toContain("Signed in · stored in a file (0600), permissions tightened");
  await click("Sign in");
  expect(container.querySelector('[data-testid="user-code"]')!.textContent).toBe("WXYZ-1234");
  await click("Open in browser");
  expect(openUrl).toHaveBeenCalledWith("https://github.com/login/device");
  expect(JSON.stringify(calls)).not.toMatch(/token|password/i);
});

it("Accounts: an address off the provider's list is shown as text and never opened, even if the host says it is fine", async () => {
  authHost({ userCode: "ABCD-1234", verificationUri: "https://github.com.evil.example/device", uriAllowed: true });
  await mount(createElement(AccountsSection, { machine }));
  await click("Sign in");
  expect(container.textContent).toContain("Unexpected address, not opened");
  expect([...container.querySelectorAll("button")].some((b) => b.textContent === "Open in browser")).toBe(false);
  expect(openUrl).not.toHaveBeenCalled();
});

it("Accounts: a terminal-mode provider shows the sign-in command, and sign out offers only a recognised vendor page", async () => {
  authHost({});
  host["auth.begin"] = () => ({ id: "f2", provider: "npm", state: "use-terminal", expiresAt: 0, terminalCommand: ["npm", "login", "--auth-type=web"] });
  host["auth.revoke"] = () => ({ provider: "github", loggedOut: true, vendorRevokeUrl: "https://evil.example/tokens" });
  await mount(createElement(AccountsSection, { machine }));
  const npmRow = container.querySelector('[data-provider="npm"]')!;
  await act(async () => [...npmRow.querySelectorAll("button")].find((b) => b.textContent === "Rotate")!.click());
  await flush();
  expect(container.textContent).toContain("Signing out here removes the local login");
  expect(container.textContent).toContain("address not recognised");
});

it("Accounts: copying a token from this Mac needs the machine name typed back", async () => {
  authHost({});
  await mount(createElement(AccountsSection, { machine }));
  await click("Add a token");
  const check = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => check.click());
  const save = () => [...container.querySelectorAll("button")].find((b) => /^Save on/.test(b.textContent ?? ""))!;
  const set = async (el: HTMLInputElement, v: string) => { await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); }); };
  await set(container.querySelector('input[aria-label="Token name"]')!, "CF");
  await set(container.querySelector('input[aria-label="Token value"]')!, "s3cret");
  expect(save().disabled).toBe(true);
  await set(container.querySelector('input[aria-label="Type the machine name"]')!, "Dev box");
  expect(save().disabled).toBe(false);
});

it("Ports: forwards one click, opens in the preview through the mapping, and auto-forwards only the open project's own servers", async () => {
  host["ports.list"] = () => [
    { port: 5173, address: "127.0.0.1", pid: 1, command: "node", cwd: "/w/app", projectId: "p1", fromSession: true, loopbackOnly: true },
    { port: 3000, address: "127.0.0.1", pid: 2, command: "ruby", cwd: "/tmp", fromSession: false, loopbackOnly: true },
  ];
  await mount(createElement(PortsSection, { machine, projectId: "p1" }));
  const forwarded = vi.mocked(invoke).mock.calls.filter(([c]) => c === "remote_forward_open").map(([, a]: any) => a.remotePort);
  expect(forwarded).toEqual([5173]);
  const row3000 = container.querySelector('[data-port="3000"]')!;
  await act(async () => [...row3000.querySelectorAll("button")].find((b) => b.textContent === "Forward")!.click());
  await flush();
  await act(async () => [...container.querySelector('[data-port="3000"]')!.querySelectorAll("button")].find((b) => b.textContent === "Open in preview")!.click());
  expect(requestPreview).toHaveBeenCalledWith("http://localhost:3000");
});

it("Set up: lists recipes with the ante stub, groups sudo items and shows progress", async () => {
  host["bootstrap.recipes"] = () => ({ agentUser: "not-configured", running: false, recipes: [
    { id: "node", title: "Node 22", needsSudo: false, default: true, runAs: "owner", requiresAnteLinux: false, state: "already-installed" },
    { id: "git", title: "git", needsSudo: true, default: true, runAs: "owner", requiresAnteLinux: false, state: "missing" },
    { id: "ante", title: "Ante", needsSudo: false, default: false, runAs: "agent", requiresAnteLinux: true, state: "requires-ante-linux" },
  ] });
  host["bootstrap.run"] = () => ({ started: true });
  host["bootstrap.status"] = () => ({ running: true, results: [{ id: "node", state: "already-installed" }, { id: "git", state: "needs-sudo", commands: ["apt-get install -y git"] }] });
  await mount(createElement(SetupSection, { machine }));
  expect(container.querySelector('[data-recipe="ante"]')!.textContent).toContain("Requires ante for Linux");
  expect(container.querySelector<HTMLInputElement>('[data-recipe="ante"] input')!.disabled).toBe(true);
  expect(container.textContent).toContain("Needs administrator");
  await click("Set up selected");
  expect(calls.find((c) => c.method === "bootstrap.run")!.params).toMatchObject({ ids: ["git"] });
  expect(container.textContent).toContain("Setting up");
  expect(container.textContent).toContain("apt-get install -y git");
});

it("Approvals: a privileged action shows machine, command and origin, and only the desktop buttons decide", async () => {
  const action = { id: "a1", argv: ["vercel", "deploy", "--prod"], cwd: "/w/app", projectId: "p1", branch: "main", origin: "phone", class: "push", tool: "vercel", summary: "Deploys to Vercel", requestedAt: 1, status: "pending", phoneMayDecide: false };
  host["actions.list"] = () => [action];
  host["actions.decide"] = () => ({ ...action, status: "done" });
  await mount(createElement(ActionApprovals, { machine }));
  expect(container.textContent).toContain("Dev box");
  expect(container.textContent).toContain("vercel deploy --prod");
  expect(container.textContent).toContain("From your phone. Can only be approved here.");
  await click("Approve");
  expect(calls.find((c) => c.method === "actions.decide")!.params).toEqual({ id: "a1", decision: "approve" });
});
