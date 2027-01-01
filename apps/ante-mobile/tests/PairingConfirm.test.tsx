import versionOne from "../compatibility/protocol-v1.json";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  pair: vi.fn(),
  forget: vi.fn(),
  retryForget: vi.fn(),
  confirmBox: vi.fn(),
  boxCheck: null as null | { name: string; phrase: string },
  pairing: null as null | { desktop: { name: string } },
  locked: false,
}));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Modal: ({ children, onRequestClose }: { children?: ReactNode; onRequestClose: () => void }) => (
    <div><button onClick={onRequestClose}>Hardware Back</button>{children}</div>
  ),
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("@/ui/theme", () => ({ themedStyles: () => () => ({}) }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => state,
}));
vi.mock("@/features/connection/AppLock", () => ({ useAppBlocked: () => state.locked }));

import { redirectSystemPath } from "@/app/+native-intent";
import { PairingConfirm } from "@/features/connection/PairingConfirm";
import {
  clearPairingRequest,
  isPairingUrl,
  planPairing,
  requestPairing,
} from "@/features/connection/pairingRequest";

const FP = "00010203" + "ab".repeat(28);
function link(name = "Studio Mac", fingerprint = FP) {
  const json = JSON.stringify({
    version: 1,
    name,
    fingerprint,
    addresses: [{ host: "100.64.0.9", port: 4433 }],
    identity: { certificate: "c", privateKey: "k" },
    expires: Math.floor(Date.now() / 1000) + 600,
  });
  const code = Buffer.from(json).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return `ante-mobile://pair?i=${code}`;
}

describe("planPairing", () => {
  it("shows the current Box name on legacy invites without renaming custom hosts", () => {
    expect(planPairing(link("Ante-box"), "pasted", { name: "Ante-box lab" })).toMatchObject({
      desktopName: "Ante Box", replaces: "Ante-box lab", autoConnect: false,
    });
  });

  it("never auto-connects, from any origin, with or without a desktop", () => {
    for (const origin of ["scanner", "pasted", "deeplink"] as const)
      for (const existing of [null, { name: "Old Mac" }]) {
        const plan = planPairing(link(), origin, existing);
        expect(plan.autoConnect).toBe(false);
        expect(plan.replaces).toBe(existing ? "Old Mac" : null);
        expect(plan.phrase).toBe("acorn amber anchor apple");
      }
  });
  it("lets only a scan with no desktop paired use the light confirm", () => {
    expect(planPairing(link(), "scanner", null).style).toBe("light");
    expect(planPairing(link(), "scanner", { name: "x" }).style).toBe("full");
    expect(planPairing(link(), "pasted", null).style).toBe("full");
    expect(planPairing(link(), "deeplink", null).style).toBe("full");
  });
  it("recognises pairing links from the system", () => {
    expect(isPairingUrl(`${versionOne.invitationScheme}://pair?i=abc`)).toBe(true);
    expect(isPairingUrl("/pair?i=abc")).toBe(true);
    expect(isPairingUrl(`${versionOne.invitationScheme}://other`)).toBe(false);
    expect(isPairingUrl("https://example.com/pair")).toBe(false);
  });
});

describe("PairingConfirm", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetAllMocks();
    state.boxCheck = null;
    state.pairing = null;
    state.locked = false;
    vi.useFakeTimers();
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => {
      clearPairingRequest();
      root.unmount();
    });
    vi.useRealTimers();
  });
  const settle = (ms = 400) => act(async () => vi.advanceTimersByTimeAsync(ms));
  const render = () => act(async () => root.render(<PairingConfirm />));
  const press = (label: string) =>
    act(async () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === label)!.click(),
    );

  const box = "ante-mobile://box?h=test-box&c=7-cobalt-fjord-ember";
  const check = { name: "Test Box", phrase: "acorn amber anchor apple" };

  it.each(["pasted", "deeplink"] as const)("refuses a %s Box link without any confirm action", async origin => {
    await render();
    await act(async () => {
      if (origin === "deeplink") redirectSystemPath({ path: box });
      else requestPairing(box, origin);
    });
    await settle();
    expect(container.textContent).toContain("Box links can’t pair");
    expect(container.textContent).not.toMatch(/Connect to|Replace|cobalt/);
    await press("OK");
    expect(state.pair).not.toHaveBeenCalled();
  });

  it.each(["Connect", "Replace"])("requires explicit %s for a scanned Box", async action => {
    if (action === "Replace") state.pairing = { desktop: { name: "Old Mac" } };
    await render();
    await act(async () => requestPairing(box, "scanner"));
    await settle();
    expect(container.textContent).toContain("Connect to test-box?");
    expect(container.textContent).toContain("run commands");
    expect(container.textContent).not.toContain("cobalt");
    // The Box takes the old pairing's place before its words are compared.
    expect(container.textContent.includes("have to pair Old Mac again")).toBe(action === "Replace");
    expect(state.pair).not.toHaveBeenCalled();
    await press(action);
    expect(state.pair).toHaveBeenCalledExactlyOnceWith(box);
    expect(container.textContent).toBe("");
  });

  it("keeps the four words ahead of incoming links and never treats Back as a match", async () => {
    state.boxCheck = check;
    await render();
    await settle();
    await act(async () => requestPairing(link(), "deeplink"));
    await press("Hardware Back");
    expect(container.textContent).toContain(check.phrase);
    expect(container.textContent).not.toContain("Studio Mac");
    // Where the words are, and the way out when an older Box shows none.
    expect(container.textContent).toContain("sudo ante-box status");
    expect(container.textContent).toContain("No security words on your Box? It needs an update.");
    expect(state.confirmBox).not.toHaveBeenCalled();
    expect(state.forget).not.toHaveBeenCalled();
    await press("Words match");
    expect(state.confirmBox).toHaveBeenCalledOnce();
    expect(state.pair).not.toHaveBeenCalled();
  });

  it("forgets a mismatch and explains manual revocation when leave is unconfirmed", async () => {
    state.boxCheck = check;
    state.forget.mockImplementation(async () => {
      state.boxCheck = null;
      return { left: false, erased: true, failed: [], olderKept: 0 };
    });
    await render();
    await settle();
    await press("Don’t match — forget");
    expect(state.forget).toHaveBeenCalledOnce();
    expect(state.confirmBox).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Revoke this phone manually on the Box");
    await press("Done");
    expect(container.textContent).toBe("");
  });

  it("does not accept a mismatch if the erase cannot start; retries unfinished local work separately", async () => {
    state.boxCheck = check;
    state.forget.mockRejectedValueOnce(new Error("journal failed")).mockImplementationOnce(async () => {
      state.boxCheck = null;
      return { left: true, erased: false, failed: ["data"], olderKept: 0 };
    });
    state.retryForget.mockResolvedValue({ left: true, erased: true, failed: [], olderKept: 0 });
    await render();
    await settle();
    await press("Don’t match — forget");
    expect(container.textContent).toContain("Couldn’t forget");
    await press("Retry erase");
    expect(container.textContent).toContain("Erase not finished");
    await press("Retry erase");
    expect(state.forget).toHaveBeenCalledTimes(2);
    expect(state.retryForget).toHaveBeenCalledOnce();
    expect(state.confirmBox).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
  });

  it.each(["ante-mobile://", `${versionOne.invitationScheme}://`, "/"])("holds %s invitations for phrase confirmation until Connect", async prefix => {
    await render();
    expect(container.textContent).toBe("");
    await act(async () => {
      expect(redirectSystemPath({ path: link().replace("ante-mobile://", prefix) })).toBe("/");
    });
    await settle();
    expect(container.textContent).toContain("Studio Mac");
    expect(container.textContent).toContain("acorn amber anchor apple");
    expect(container.textContent).toContain("outside Ante");
    expect(state.pair).not.toHaveBeenCalled();
    await press("Connect");
    expect(state.pair).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("");
  });

  it("says which desktop an external link would replace, and never replaces on its own", async () => {
    state.pairing = { desktop: { name: "Old Mac" } };
    await render();
    await act(async () => requestPairing(link(), "deeplink"));
    await settle();
    expect(container.textContent).toContain("replace Old Mac");
    expect(container.textContent).not.toContain("have to pair Old Mac again");
    expect(state.pair).not.toHaveBeenCalled();
    await press("Cancel");
    expect(state.pair).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
  });

  it("waits behind the app lock and the cover, then a moment", async () => {
    state.locked = true;
    await render();
    await act(async () => requestPairing(link(), "deeplink"));
    expect(container.textContent).toBe("");
    await settle(2_000);
    expect(container.textContent).toBe("");
    state.locked = false;
    await render();
    // Not at the instant the lock or cover leaves: that Modal is still
    // dismissing, and a second one can't present over it.
    await settle(399);
    expect(container.textContent).toBe("");
    await settle(1);
    expect(container.textContent).toContain("Studio Mac");
  });

  it("goes away at once if the cover comes back, and waits again", async () => {
    await render();
    await act(async () => requestPairing(link(), "deeplink"));
    await settle();
    expect(container.textContent).toContain("Studio Mac");
    state.locked = true;
    await render();
    expect(container.textContent).toBe("");
    state.locked = false;
    await render();
    expect(container.textContent).toBe("");
    await settle();
    expect(container.textContent).toContain("Studio Mac");
  });

  it("explains a bad link instead of pairing", async () => {
    await render();
    await act(async () => requestPairing(`${versionOne.invitationScheme}://pair?i=%%%`, "pasted"));
    await settle();
    expect(container.textContent).toContain("Can’t use this link");
    expect(state.pair).not.toHaveBeenCalled();
  });
});
