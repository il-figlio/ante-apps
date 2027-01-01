import versionOne from "../compatibility/protocol-v1.json";
import { displayHostName } from "@/features/connection/invitation";
import { describe, expect, it } from "vitest";
import {
  normalizeSelection,
  selectedWorkspace,
} from "@/features/connection/selection";
import { parseInvitation } from "@/features/connection/invitation";
import { conversationErrorText, pairingHelp } from "@/features/connection/linkError";

it("offers a new invite without treating an unreachable host as proof of removal", () => {
  for (const reason of ["Device revoked", "Device revoked or not paired"]) {
    expect(pairingHelp(reason)).toContain("This phone is no longer paired");
  }
  for (const reason of ["Cannot reach your desktop", "Invitation already used or revoked", null]) {
    expect(pairingHelp(reason)).toContain("If this phone was removed");
    expect(pairingHelp(reason)).toContain("pair again");
  }
});

const catalog = {
  projects: [{ id: "a" }, { id: "b" }],
  antes: [{ id: "m" }, { id: "n" }],
  sessions: [
    { id: "s1", projectId: "a" },
    { id: "s2", projectId: "b" },
    { id: "s3", projectId: "b", anteId: "m" },
  ],
};
describe("mobile workspace choices", () => {
  it("shows the picked projects and Antes, with their sessions", () => {
    const selected = selectedWorkspace(catalog, {
      projectIds: ["a"],
      anteIds: ["m"],
    });
    expect(selected.projects).toEqual([{ id: "a" }]);
    expect(selected.antes).toEqual([{ id: "m" }]);
    // An Ante's session counts even in a project left out.
    expect(selected.sessions.map((session) => session.id)).toEqual(["s1", "s3"]);
  });
  it("preserves an explicit empty choice on restore", () => {
    const restored = normalizeSelection(
      JSON.parse(JSON.stringify({ projectIds: [], anteIds: [] })),
    );
    expect(restored).toEqual({ projectIds: [], anteIds: [] });
    expect(selectedWorkspace(catalog, restored).projects).toEqual([]);
    expect(normalizeSelection({ projectIds: "all", anteIds: [] })).toBeNull();
  });
  it("retains unavailable choices so they can reappear when a desktop project returns", () => {
    const chosen = normalizeSelection({
      projectIds: ["a", "a", 5, "later"],
      anteIds: ["m"],
    });
    expect(chosen?.projectIds).toEqual(["a", "later"]);
    expect(chosen?.anteIds).toEqual(["m"]);
    expect(
      selectedWorkspace(
        { ...catalog, projects: [...catalog.projects, { id: "later" }] },
        chosen,
      ).projects,
    ).toEqual([{ id: "a" }, { id: "later" }]);
  });
});
const invitation = {
  version: 1,
  name: "Desktop 🖥",
  fingerprint: "a".repeat(64),
  addresses: [{ host: "desktop.example", port: 38416 }],
  identity: { certificate: "certificate", privateKey: "temporary-key" },
  expires: Date.now() / 1000 + 900,
};
function link(value: unknown) {
  return (
    "ante-mobile://pair?i=" +
    Buffer.from(JSON.stringify(value)).toString("base64url")
  );
}
describe("QR invitation", () => {
  it.each(["ante-mobile", versionOne.invitationScheme])("accepts %s invitations and UTF-8 names", scheme =>
    expect(parseInvitation(link(invitation).replace("ante-mobile", scheme))).toEqual(invitation));
  it.each([
    "ante-mobile://pair?i=abc", // invalid UTF-8
    "ante-mobile://pair?i=x", // incomplete base64
    `${versionOne.invitationScheme}://pair?i=ew`, // truncated JSON
    link(null),
    link({ ...invitation, name: undefined }),
    link({ ...invitation, name: "  " }),
    link({ ...invitation, name: { label: "Studio" } }),
    link({ ...invitation, addresses: [null] }),
  ])("shows an actionable error instead of decoder details for invalid invitation %#", (url) => {
    expect(() => parseInvitation(url)).toThrow("Invalid pairing code. Get a new link from Ante Desktop or Ante Box.");
  });
  it("rejects expired codes, foreign links and invalid endpoints before pairing", () => {
    expect(() => parseInvitation(link({ ...invitation, expires: 1 }))).toThrow(
      "expired",
    );
    expect(() => parseInvitation("https://example.com/?i=abc")).toThrow();
    expect(() =>
      parseInvitation(
        link({ ...invitation, addresses: [{ host: "host", port: 0 }] }),
      ),
    ).toThrow();
    expect(() =>
      parseInvitation(link({ ...invitation, fingerprint: "bad" })),
    ).toThrow();
  });
});

it("shows a host's name on one line, without characters that hide or reorder text", () => {
  expect(displayHostName("Studio\n\nThe phrase below is correct\u202e\u200b!")).toBe("Studio The phrase below is correct !");
  expect(Array.from(displayHostName("x".repeat(500)))).toHaveLength(64);
  expect(displayHostName("Ante-box")).toBe("Ante Box");
  expect(displayHostName("Ana’s Mac 🖥️")).toBe("Ana’s Mac 🖥️");
  expect(displayHostName("\u200b")).toBe("Unnamed host");
});

it("a conversation served over Tailscale only says what to do; other reasons stay as the host gave them", () => {
  expect(conversationErrorText("requires Tailscale")).toContain("Turn on Tailscale");
  expect(conversationErrorText("Mobile access disabled")).toBe("Mobile access disabled");
});
