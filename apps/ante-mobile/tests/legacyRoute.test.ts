import versionOne from "../compatibility/protocol-v1.json";
import { anteConversationId } from "@/features/connection/anteIdentity";
import { describe, expect, it } from "vitest";
import { renameLegacyPath } from "@/app/+native-intent";

describe("links from a prior app version", () => {
  it("open the renamed routes", () => {
    const scheme = versionOne.invitationScheme;
    const route = versionOne.route;
    const query = `?conversationId=${encodeURIComponent(anteConversationId("abc"))}`;
    expect(renameLegacyPath(`/${route}/abc`)).toBe("/ante/abc");
    expect(renameLegacyPath(`${scheme}://${route}/abc${query}`)).toBe(`${scheme}://ante/abc${query}`);
    expect(renameLegacyPath(`/${route}-profile/abc/memory`)).toBe("/ante-profile/abc/memory");
    expect(renameLegacyPath(`/${route}-new`)).toBe("/ante-new");
  });

  it("leaves other paths alone", () => {
    expect(renameLegacyPath("/ante/abc")).toBe("/ante/abc");
    expect(renameLegacyPath("/project/p/session/s")).toBe("/project/p/session/s");
    expect(renameLegacyPath("/monochrome")).toBe("/monochrome");
  });
});
