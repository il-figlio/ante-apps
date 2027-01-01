import { anteConversationId } from "@/features/connection/anteIdentity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { LinkError } from "@/features/connection/linkError";
import { openHost } from "@/features/connection/hostWrites";
import { AnteChoices, AnteChoose, useAnteChoose } from "@/features/sessions/AnteCards";
import { freeReply } from "@/features/sessions/replyLocks";

vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ pairing: { desktop: { fingerprint: "desktop" } } }),
}));

vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityState }: {
    children?: ReactNode; onPress?: () => void; disabled?: boolean; accessibilityLabel?: string;
    accessibilityState?: { checked?: boolean };
  }) => (
    <button aria-label={accessibilityLabel} aria-checked={accessibilityState?.checked} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/theme", () => ({
  themedStyles: () => () => new Proxy({}, { get: () => ({}) }),
  useColors: () => ({ content: "#000" }),
  withAlpha: () => "#000",
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const send = vi.fn();
let native: ReturnType<typeof useAnteChoose> = null;
/** The native transcript's rows: they call the shared handler, and stay live until the reply is in. */
function NativeRows() {
  native = useAnteChoose();
  return null;
}
const option = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
beforeEach(() => {
  vi.clearAllMocks();
  openHost("desktop");
  host = document.createElement("div");
  root = createRoot(host);
  act(() =>
    root.render(
      <AnteChoose value={{ conversationId: anteConversationId("ante"), send }}>
        <AnteChoices card="card-a" options={["Yes", "No"]} />
        <NativeRows />
      </AnteChoose>,
    ),
  );
});
afterEach(() => act(() => root.unmount()));

it("a refused suggested reply can be picked again, and says why", async () => {
  send.mockRejectedValueOnce(new LinkError("This session is busy", "desktop", "invalid"));
  await act(async () => option("Yes").click());
  expect(Alert.alert).toHaveBeenCalledWith("Couldn’t send", "This session is busy");
  expect(option("Yes").getAttribute("aria-checked")).toBe("false");
  expect(option("No").disabled).toBe(false);
  send.mockResolvedValueOnce(undefined);
  await act(async () => option("No").click());
  expect(send).toHaveBeenLastCalledWith("No", "card-a", expect.any(Function));
  expect(option("No").getAttribute("aria-checked")).toBe("true");
});

it("a suggested reply whose delivery is not confirmed stays picked, so it isn't sent twice", async () => {
  send.mockRejectedValueOnce(new LinkError("connection lost: timed out", "link", null));
  await act(async () => option("Yes").click());
  expect(Alert.alert).toHaveBeenCalledWith(
    "Delivery not confirmed",
    "Your message may have arrived. Check the conversation before sending again.",
  );
  expect(option("Yes").getAttribute("aria-checked")).toBe("true");
  expect(option("No").disabled).toBe(true);
});

// Finding 12: the native transcript's rows had no lock of their own.
it("two native picks before the first answer send one reply; a refusal frees the card, a lost reply doesn't", async () => {
  let refuse!: (reason: unknown) => void;
  send.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
  let first: Promise<boolean> | undefined;
  let second: Promise<boolean> | undefined;
  act(() => {
    first = native!("Yes", "card-a");
    second = native!("No", "card-a");
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(await second).toBe(false);
  await act(async () => refuse(new LinkError("This session is busy", "desktop", "invalid")));
  expect(await first).toBe(false);
  send.mockRejectedValueOnce(new LinkError("connection lost: timed out", "link", null));
  await act(async () => void (await native!("No", "card-a")));
  await act(async () => void (await native!("Yes", "card-a")));
  expect(send.mock.calls.map(([text]) => text)).toEqual(["Yes", "No"]);
  // The next card is a new one.
  send.mockResolvedValueOnce(undefined);
  await act(async () => void (await native!("Yes", "card-b")));
  expect(send).toHaveBeenLastCalledWith("Yes", "card-b", expect.any(Function));
  expect(send).toHaveBeenCalledTimes(3);
});

// Finding 6: the lock was a count of the user's messages, which a reopened chat can show again.
it("a new card is its own, however many messages the chat shows", async () => {
  send.mockResolvedValue(undefined);
  expect(await native!("Yes", "card-a")).toBe(true);
  expect(await native!("No", "card-b")).toBe(true);
  expect(send.mock.calls.map(([text]) => text)).toEqual(["Yes", "No"]);
});

it("a reply found never to have run frees its card", async () => {
  send.mockImplementationOnce(async (_text: string, _card: string, onId: (id: string) => void) => {
    onId("id-1");
    throw new LinkError("connection lost: timed out", "link", null);
  });
  await act(async () => option("Yes").click());
  expect(option("No").disabled).toBe(true);
  act(() => freeReply("desktop", "id-1"));
  expect(option("No").disabled).toBe(false);
  send.mockResolvedValueOnce(undefined);
  await act(async () => option("No").click());
  expect(send).toHaveBeenCalledTimes(2);
});

it("a tap on the card itself after a native pick sends nothing more", async () => {
  send.mockReturnValueOnce(new Promise(() => {}));
  act(() => void native!("Yes", "card-a"));
  await act(async () => option("No").click());
  expect(send).toHaveBeenCalledTimes(1);
  expect(option("No").getAttribute("aria-checked")).toBe("false");
});
