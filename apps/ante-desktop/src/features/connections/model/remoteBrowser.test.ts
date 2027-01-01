import { beforeEach, describe, expect, it, vi } from "vitest";

const { remoteRequest, invoke } = vi.hoisted(() => ({ remoteRequest: vi.fn(), invoke: vi.fn() }));
vi.mock("./connections", () => ({ remoteRequest }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import {
  approvalLines,
  beginOwnerEntry,
  discardOwnerEntry,
  finishOwnerEntry,
  hasRemoteBrowser,
  hasSharing,
  minutesLeft,
  openRemoteBrowser,
  type HostApproval,
} from "./remoteBrowser";

const viewer = { port: 41234, password: "pw", viewOnly: false };
let order: string[];

beforeEach(() => {
  remoteRequest.mockReset();
  invoke.mockReset();
  order = [];
  remoteRequest.mockImplementation(async (_machine: string, method: string) => {
    order.push(method);
    if (method === "browser.entry.begin") return { viewer, origin: "https://accounts.example.com" };
    if (method === "browser.viewer.open") return { ...viewer, viewOnly: true };
    if (method === "browser.entry.done") return { origin: "https://accounts.example.com", durationMs: 5, cleared: 2 };
    return {};
  });
  invoke.mockImplementation(async (command: string) => {
    order.push(command);
    return command === "remote_viewer_forward_open" ? { localPort: 50123 } : undefined;
  });
});

describe("capabilities", () => {
  it("are read from the host descriptor", () => {
    expect(hasRemoteBrowser({ capabilities: ["browser"] })).toBe(true);
    expect(hasRemoteBrowser({ capabilities: ["sessions"] })).toBe(false);
    expect(hasRemoteBrowser(undefined)).toBe(false);
    expect(hasSharing({ capabilities: ["tunnel.share"] })).toBe(true);
    expect(hasSharing({ capabilities: [] })).toBe(false);
  });
});

describe("Enter credentials yourself", () => {
  it("asks the host to go blind FIRST; only then forwards the viewer and opens its window", async () => {
    const begun = await beginOwnerEntry("m1");
    expect(begun.origin).toBe("https://accounts.example.com");
    expect(order).toEqual(["browser.entry.begin", "remote_viewer_forward_open", "remote_browser_window_open"]);
    expect(invoke).toHaveBeenCalledWith("remote_viewer_forward_open", { machineId: "m1", remotePort: 41234 });
    expect(invoke).toHaveBeenCalledWith("remote_browser_window_open", { machineId: "m1", localPort: 50123, password: "pw", viewOnly: false });
  });

  it("opens no window when the host cannot make the agent blind", async () => {
    remoteRequest.mockRejectedValueOnce(new Error("Could not confirm the agent is blind"));
    await expect(beginOwnerEntry("m1")).rejects.toThrow("blind");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("if the window cannot open, the entry is held (agent still shut out) and the forward closed", async () => {
    invoke.mockImplementation(async (command: string) => {
      order.push(command);
      if (command === "remote_browser_window_open") throw new Error("no window");
      return command === "remote_viewer_forward_open" ? { localPort: 50123 } : undefined;
    });
    await expect(beginOwnerEntry("m1")).rejects.toThrow("no window");
    expect(order).toEqual(["browser.entry.begin", "remote_viewer_forward_open", "remote_browser_window_open", "remote_forward_close", "browser.entry.hold"]);
    expect(order).not.toContain("browser.entry.done");
  });

  it("Done hands back first and then closes the forward; Discard likewise", async () => {
    await finishOwnerEntry("m1", 41234);
    expect(order).toEqual(["browser.entry.done", "remote_forward_close"]);
    order.length = 0;
    await discardOwnerEntry("m1", 41234);
    expect(order).toEqual(["browser.entry.discard", "remote_forward_close"]);
  });
});

describe("Open remote browser", () => {
  it("is a view-only viewer and does not touch the owner-entry methods", async () => {
    const info = await openRemoteBrowser("m1");
    expect(info.viewOnly).toBe(true);
    expect(order).toEqual(["browser.viewer.open", "remote_viewer_forward_open", "remote_browser_window_open"]);
    expect(invoke).toHaveBeenCalledWith("remote_browser_window_open", expect.objectContaining({ viewOnly: true }));
  });

  it("closes the viewer again when its window cannot open", async () => {
    invoke.mockImplementation(async (command: string) => {
      order.push(command);
      if (command === "remote_viewer_forward_open") throw new Error("ssh down");
      return undefined;
    });
    await expect(openRemoteBrowser("m1")).rejects.toThrow("ssh down");
    expect(order).toEqual(["browser.viewer.open", "remote_viewer_forward_open", "browser.viewer.close"]);
  });
});

describe("what an approval shows", () => {
  const commit: HostApproval = { id: "1", kind: "browser.commit", title: "t", phoneMayDecide: false, expiresAt: 0, detail: { method: "POST", origin: "https://shop.example.com", path: "/checkout", fields: ["card", "cvv"], queryNames: ["step"] } };
  const share: HostApproval = { id: "2", kind: "tunnel.share", title: "t", phoneMayDecide: false, expiresAt: 0, detail: { port: 3000, process: "node", minutes: 60, server: "tunnel.ts.net", reach: "Devices on your tailnet that have the link. The link is the only protection.", warning: "Anyone with the link can reach this server; the link is the only protection." } };

  it("a commit shows the method, origin, path and field NAMES", () => {
    expect(approvalLines(commit)).toEqual(["POST https://shop.example.com/checkout", "Fields: card, cvv", "Query: step"]);
  });

  it("a share shows the port, the process, the server, who can reach it and the warning", () => {
    const lines = approvalLines(share);
    expect(lines[0]).toBe("Port 3000 (node) for 60 minutes");
    expect(lines).toContain("Tunnel server: tunnel.ts.net");
    expect(lines.at(-1)).toContain("the link is the only protection");
  });
});

describe("minutesLeft", () => {
  it("rounds up and never goes negative", () => {
    expect(minutesLeft(120_001, 0)).toBe(3);
    expect(minutesLeft(60_000, 0)).toBe(1);
    expect(minutesLeft(0, 5_000)).toBe(0);
  });
});
