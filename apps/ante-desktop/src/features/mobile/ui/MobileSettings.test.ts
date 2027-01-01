// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import QRCode from "qrcode";
import {
  MobileSettings as GatedMobileSettings,
  MobileSettingsPanel as MobileSettings,
  PHONE_PAIRING_ENABLED,
} from "./MobileSettings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const asking = vi.hoisted(() => ({ yes: true }));
vi.mock("../../../platform/tauri/askFirst", () => ({ askFirst: async () => asking.yes }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("qrcode", () => ({
  default: { toDataURL: vi.fn(async () => "data:image/png;base64,qr") },
}));

let container: HTMLDivElement;
let root: Root;
let enabled: boolean;
let routerAllowed: boolean | undefined;
let listenMode: "tailscale" | "tailscale+lan" | undefined;
let devices: { id: string; name: string; fingerprint: string }[];
let sandboxPhoneTurns: boolean | undefined;
let claudeToken: string | undefined;

let remoteAddress = "";
let problem: string | null = null;

beforeEach(() => {
  remoteAddress = "";
  problem = null;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  enabled = false;
  routerAllowed = undefined;
  devices = [];
  sandboxPhoneTurns = undefined;
  claudeToken = undefined;
  listenMode = undefined;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "mobile_status")
      return {
        enabled,
        listening: enabled,
        name: "Desktop",
        fingerprint: null,
        openRouter: false,
        routerAllowed,
        listenMode,
        remoteAddress,
        routerStatus: "Off",
        problem,
        addresses: [],
        devices: [...devices],
        ...(sandboxPhoneTurns === undefined ? {} : { sandboxPhoneTurns }),
      };
    if (command === "mobile_set_sandbox_phone_turns") {
      sandboxPhoneTurns = (args as { enabled: boolean }).enabled;
      return;
    }
    if (command === "claude_phone_token_status") return claudeToken !== undefined;
    if (command === "claude_phone_token_save") {
      claudeToken = (args as { token: string }).token;
      return;
    }
    if (command === "claude_phone_token_remove") {
      claudeToken = undefined;
      return;
    }
    if (command === "mobile_sandbox_phone_turns") return sandboxPhoneTurns !== false;
    if (command === "mobile_set_keep_awake") return;
    if (command === "mobile_configure") {
      enabled = (args as { enabled: boolean }).enabled;
      remoteAddress =
        (args as { remoteAddress?: string }).remoteAddress ?? remoteAddress;
      listenMode =
        (args as { listenMode?: typeof listenMode }).listenMode ?? listenMode;
      return;
    }
    if (command === "mobile_invite")
      return { url: "ante-mobile://pair?i=x", expires: Date.now() / 1000 + 900, phrase: "acorn amber anchor apple" };
    if (command === "mobile_revoke") {
      devices = devices.filter(
        (device) => device.id !== (args as { deviceId: string }).deviceId,
      );
      return;
    }
    if (command === "mobile_cancel_invite") return;
    throw new Error(`Unexpected command ${command}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const button = (name: string) =>
  [...document.body.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === name,
  )!;
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));

it("turns on mobile access, shows the code, and closes it once a phone pairs", async () => {
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  expect(container.textContent).toContain("Phone access is off.");
  expect(container.textContent).toContain("Pair your iPhone or iPad with Ante Mobile");
  expect(invoke).not.toHaveBeenCalledWith("mobile_configure", expect.anything());

  await act(async () => button("Pair phone").click());
  await settle();
  expect(invoke).toHaveBeenCalledWith(
    "mobile_configure",
    expect.objectContaining({ enabled: true }),
  );
  const dialog = document.body.querySelector('[role="dialog"]');
  expect(dialog?.querySelector("img")?.getAttribute("src")).toContain("qr");
  expect(dialog?.textContent).toContain("Expires in 15:00");
  expect(container.textContent).not.toContain("Phone access is off.");
  // The words come from the desktop, never from the link shown (which here has none).
  expect(dialog?.textContent).toContain(
    "Check that your phone shows these four words before you tap Connect.acorn amber anchor apple",
  );
  // The phone's own button labels.
  expect(dialog?.textContent).toContain("Scan Desktop QR");
  expect(dialog?.textContent).toContain("“Paste Desktop invitation”");

  devices = [{ id: "p1", name: "Nick’s iPhone", fingerprint: "f" }];
  await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(container.textContent).toContain("Nick’s iPhone is paired.");
});

it("removes the revoked QR code even if rendering its replacement fails", async () => {
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  await act(async () => button("Pair phone").click());
  const dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector("img")).not.toBeNull();
  vi.mocked(QRCode.toDataURL).mockRejectedValueOnce(new Error("render failed"));
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Make a new code"]')!.click());
  expect(dialog.querySelector("img")).toBeNull();
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("Copy the pairing link");
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Make a new code"]')!.click());
  expect(dialog.querySelector("img")).not.toBeNull();
  expect(dialog.querySelector('[role="alert"]')).toBeNull();
});

it("asks before removing a paired phone", async () => {
  enabled = true;
  devices = [{ id: "p1", name: "Pixel", fingerprint: "f" }];
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();

  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Remove Pixel"]')!
      .click(),
  );
  expect(invoke).not.toHaveBeenCalledWith("mobile_revoke", expect.anything());
  await act(async () => button("Remove phone").click());
  await settle();
  expect(invoke).toHaveBeenCalledWith("mobile_revoke", { deviceId: "p1" });
  expect(container.textContent).toContain("Pixel was removed.");
});

it("only starts phone settings in a pairing build", async () => {
  await act(async () => root.render(createElement(GatedMobileSettings)));
  if (PHONE_PAIRING_ENABLED) {
    expect(invoke).toHaveBeenCalledWith("mobile_status");
    return;
  }
  expect(container.innerHTML).toBe("");
  expect(vi.mocked(invoke)).not.toHaveBeenCalled();
});

it("hides the router toggle unless the desktop was launched with ANTE_MOBILE_ROUTER=1", async () => {
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  expect(container.textContent).toContain("Remote address");
  expect(container.textContent).not.toContain("Open the router port");

  routerAllowed = false;
  await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
  expect(container.textContent).not.toContain("Open the router port");

  routerAllowed = true;
  await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
  expect(container.textContent).toContain("Open the router port");
});

it("says that phone pairing is experimental and that the iPhone app needs an invitation", async () => {
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  expect(container.textContent).toContain("Experimental");
  expect(container.textContent).toContain("invite-only beta");
});

it("does not mention TestFlight", async () => {
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  expect(container.textContent).not.toContain("TestFlight");
});

it("describes the real listen default and never suggests public access", async () => {
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  const text = container.textContent ?? "";
  // The default depends on the Mac: Tailscale only when it has a tailnet
  // address at startup, Tailscale + local network otherwise.
  expect(text).not.toContain("By default only Tailscale is allowed");
  expect(text).toContain("Tailscale only");
  expect(text).toContain("has a Tailscale address when it starts");
  expect(text).toContain("Tailscale + local network");
  expect(text).toContain("MagicDNS");
  expect(text).toContain("Public addresses are refused");
  expect(text).not.toContain("without any setup");
  expect(text).not.toMatch(/forward UDP|public hostname|public address\b(?! are refused)/i);
  expect(
    container.querySelector<HTMLInputElement>('[aria-label="Remote address"]')!
      .placeholder,
  ).toContain("100.x");
});

it("explains Tailscale and lets the user choose where to listen", async () => {
  listenMode = "tailscale";
  enabled = true;
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  expect(container.textContent).toContain("Install Tailscale on this Mac");
  expect(container.textContent).toContain("tailnet");
  const select = container.querySelector<HTMLSelectElement>(
    '[aria-label="Listen on"]',
  )!;
  expect(select.value).toBe("tailscale");
  expect([...select.options].map((o) => o.textContent)).toEqual([
    "Tailscale only",
    "Tailscale + local network",
  ]);

  await act(async () => {
    select.value = "tailscale+lan";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  expect(invoke).toHaveBeenCalledWith(
    "mobile_configure",
    expect.objectContaining({ enabled: true, listenMode: "tailscale+lan" }),
  );
  expect(
    container.querySelector<HTMLSelectElement>('[aria-label="Listen on"]')!
      .value,
  ).toBe("tailscale+lan");
});

it("pairing keeps an address another window saved, and shows it", async () => {
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  await act(async () => button("Pair phone").click());
  await settle();
  remoteAddress = "mac.tail.ts.net:38416";
  await act(async () => void (await vi.advanceTimersByTimeAsync(2_100)));
  const field = () =>
    container.querySelector<HTMLInputElement>('input[aria-label="Public address"], details input:not([type="checkbox"])')!;
  expect(field().value).toBe("mac.tail.ts.net:38416");
  const call = vi.mocked(invoke).mock.calls.find(([command]) => command === "mobile_configure")!;
  expect(call[1]).not.toHaveProperty("remoteAddress");

  // Half typed: news from elsewhere stays out of the field, and Save sends what was typed.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), "100.64.0.9:1");
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  remoteAddress = "other.tail.ts.net:1";
  await act(async () => void (await vi.advanceTimersByTimeAsync(2_100)));
  expect(field().value).toBe("100.64.0.9:1");
  const save = field().closest("div")!.querySelector("button")!;
  await act(async () => save.click());
  await settle();
  expect(remoteAddress).toBe("100.64.0.9:1");
  expect(field().value).toBe("100.64.0.9:1");
  expect(save.disabled).toBe(true);
});

it("does not send a listen mode when only pairing", async () => {
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  await act(async () => button("Pair phone").click());
  await settle();
  const call = vi
    .mocked(invoke)
    .mock.calls.find(([command]) => command === "mobile_configure")!;
  expect(call[1]).not.toHaveProperty("listenMode");
});

it("says plainly that a sleeping Mac cannot run phone turns and offers to stay awake only while one runs", async () => {
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  const section = container.querySelector('[aria-label="Keep this Mac awake for phone turns"]')!;
  expect(section.textContent).toContain("A sleeping Mac cannot run phone turns");
  await act(async () => button("Keep awake").click());
  expect(invoke).toHaveBeenCalledWith("mobile_set_keep_awake", { enabled: true });
});

it("shows Sandbox phone turns on by default and asks before turning it off", async () => {
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  const section = () => container.querySelector('[aria-label="Sandbox phone turns"]')!;
  expect(section().textContent).toContain("On.");
  expect(section().textContent).toContain("cannot reach your keychain");

  await act(async () => button("Turn off").click());
  expect(invoke).not.toHaveBeenCalledWith("mobile_set_sandbox_phone_turns", expect.anything());
  expect(document.body.querySelector('[role="alertdialog"]')?.textContent).toContain("run commands as you");
  await act(async () => button("Cancel").click());
  expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();

  await act(async () => button("Turn off").click());
  await act(async () => button("Turn the sandbox off").click());
  await settle();
  expect(invoke).toHaveBeenCalledWith("mobile_set_sandbox_phone_turns", { enabled: false });
  await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
  expect(section().textContent).toContain("acts as you");

  await act(async () => button("Turn on").click());
  await settle();
  expect(invoke).toHaveBeenCalledWith("mobile_set_sandbox_phone_turns", { enabled: true });
});

it("distinguishes denied access from a missing token and imports only on request", async () => {
  const invokeDefault = vi.mocked(invoke).getMockImplementation()!;
  let denied = true;
  let imports = 0;
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "claude_phone_token_status" && denied) throw Error("denied");
    if (command === "claude_phone_token_import") {
      if (++imports === 1) throw Error("Import denied");
      return;
    }
    return invokeDefault(command, args);
  });
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  expect(container.textContent).toContain("Keychain access is unavailable");
  expect(container.textContent).not.toContain("No token is saved");
  denied = false;
  await act(async () => button("Retry Keychain access").click());
  expect(invoke).not.toHaveBeenCalledWith("claude_phone_token_import");
  await act(async () => button("Import from the previous version via Keychain…").click());
  expect(container.querySelector('[aria-label="Sandbox phone turns"] [role="alert"]')?.textContent).toBe("Import denied");
  await act(async () => void (await vi.advanceTimersByTimeAsync(6000)));
  expect(imports).toBe(1);
  await act(async () => button("Import from the previous version via Keychain…").click());
  expect(container.textContent).not.toContain("Import denied");
  expect(container.textContent).toContain("A token is saved");
});

it("saves, shows only set or not set, replaces and removes the Claude token for phone turns", async () => {
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  const field = () =>
    container.querySelector<HTMLInputElement>('[aria-label="Claude token for phone turns"]');
  expect(container.textContent).toContain("Run `claude setup-token` in a terminal and paste the token here.");
  expect(container.textContent).toContain("No token is saved.");
  expect(field()?.type).toBe("password");

  const set = (value: string) =>
    act(async () => {
      const input = field()!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await set("fake-token-abc");
  await act(async () => button("Save").click());
  await settle();
  expect(invoke).toHaveBeenCalledWith("claude_phone_token_save", { token: "fake-token-abc" });
  expect(container.textContent).toContain("A token is saved");
  // The value is not shown or kept anywhere in the page.
  expect(container.innerHTML).not.toContain("fake-token-abc");
  expect(field()).toBeNull();

  await act(async () => button("Replace").click());
  expect(field()?.value).toBe("");
  await set("fake-token-def");
  await act(async () => button("Save").click());
  await settle();
  expect(claudeToken).toBe("fake-token-def");

  asking.yes = false;
  await act(async () => button("Remove").click());
  await settle();
  expect(invoke).not.toHaveBeenCalledWith("claude_phone_token_remove");
  asking.yes = true;
  await act(async () => button("Remove").click());
  await settle();
  expect(invoke).toHaveBeenCalledWith("claude_phone_token_remove");
  expect(container.textContent).toContain("No token is saved.");
});

it("says that the saved settings could not be read", async () => {
  problem = "The phone settings could not be read, so phone access is off and phones must be paired again.";
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(problem);
});

it("does not take a change to the Claude token while it is being saved", async () => {
  await act(async () => root.render(createElement(MobileSettings)));
  await settle();
  const field = () => container.querySelector<HTMLInputElement>('[aria-label="Claude token for phone turns"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), "fake-token");
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(field().readOnly).toBe(false);
  const answer = vi.mocked(invoke).getMockImplementation()!;
  let refuse!: (reason: Error) => void;
  vi.mocked(invoke).mockImplementation((command, args) =>
    command === "claude_phone_token_save" ? new Promise((_, reject) => (refuse = reject)) : answer(command, args),
  );
  await act(async () => button("Save").click());
  expect(field().readOnly).toBe(true);
  await act(async () => refuse(new Error("Keychain is locked")));
  expect(field().readOnly).toBe(false);
  expect(field().value).toBe("fake-token");
});
