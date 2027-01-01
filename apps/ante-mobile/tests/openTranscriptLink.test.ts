import versionOne from "../compatibility/protocol-v1.json";
import { beforeEach, describe, expect, it, vi } from "vitest";

const rn = vi.hoisted(() => ({ alert: vi.fn(), openURL: vi.fn() }));
vi.mock("react-native", () => ({
  Alert: { alert: rn.alert },
  Linking: { openURL: rn.openURL },
}));

import { openTranscriptLink } from "@/features/sessions/openTranscriptLink";

const buttons = () => rn.alert.mock.calls[0][2] as { text: string; onPress?: () => void }[];

beforeEach(() => {
  vi.clearAllMocks();
  rn.openURL.mockResolvedValue(true);
});

describe("openTranscriptLink", () => {
  it("asks first, showing the full URL as plain text, and opens nothing yet", () => {
    const url = "https://evil.example/login?next=https://ante.app/&token=abc123#frag";
    expect(openTranscriptLink(url)).toBe(true);
    expect(rn.alert).toHaveBeenCalledOnce();
    expect(rn.alert.mock.calls[0][1]).toBe(url);
    expect(rn.openURL).not.toHaveBeenCalled();
  });

  it("opens only on Open", () => {
    openTranscriptLink("https://example.com/a");
    buttons().find((button) => button.text === "Open")?.onPress?.();
    expect(rn.openURL).toHaveBeenCalledWith("https://example.com/a");
  });

  it("does not open on Cancel", () => {
    openTranscriptLink("http://example.com");
    const cancel = buttons().find((button) => button.text === "Cancel");
    expect(cancel?.onPress).toBeUndefined();
    expect(rn.openURL).not.toHaveBeenCalled();
  });

  it("confirms mailto links too", () => {
    expect(openTranscriptLink("mailto:a@example.com")).toBe(true);
    expect(rn.alert.mock.calls[0][1]).toBe("mailto:a@example.com");
  });

  it.each([
    "ante-mobile://pair?i=abc",
    `${versionOne.invitationScheme}://pair?i=abc`,
    "ante-file:src/a.ts",
    "javascript:alert(1)",
    "tel:123",
    "sms:123",
    "file:///etc/passwd",
    "data:text/html,hi",
    "//example.com",
    "",
  ])("ignores %s", (url) => {
    expect(openTranscriptLink(url)).toBe(false);
    expect(rn.alert).not.toHaveBeenCalled();
    expect(rn.openURL).not.toHaveBeenCalled();
  });
});
